import {openTestStore} from './helpers/pg-test-harness.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EvidenceStore } from '../src/evidence-store.js';
import { FactStreamReader } from '../src/fact-stream.js';
import { createTimeAllocationPlugin } from '../src/plugins/time-allocation/index.js';
import { localDayUtcBounds } from '../src/plugins/insight-dates.js';

const day = '2026-11-05';
const base = Date.parse(day + 'T12:00:00Z');

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'mote-time-allocation-'));
  const store = await openTestStore(dir);
  const facts = new FactStreamReader(store);
  const plugin = createTimeAllocationPlugin({ store, facts, owner: () => {}, isModelConfigured: () => false });
  t.after(async () => { await plugin.close(); await store.close(); rmSync(dir, { recursive: true, force: true }); });
  await plugin.build.enable();
  return { store, facts, time: plugin.store };
}

function interval(deviceId: string, appId: string, start: number, end: number, source: 'activity' | 'media' = 'activity') {
  const capturedAt = new Date(end).toISOString();
  return {
    id: randomUUID(), deviceId, deviceName: deviceId, platform: deviceId === 'mac' ? 'macos' : 'android',
    capturedAt, durationMs: end - start, source, appId, appName: appId,
    privacy: { collection: source === 'activity' ? 'activity' : 'content' },
    ...(source === 'media' ? { metadata: { version: 1, observedAt: capturedAt, media: {
      status: 'available', observedAt: capturedAt,
      sessions: [{ appId, appName: appId, sessionId: 'generated', playbackState: 'playing', appVisibility: 'background', playbackType: 'local' }],
    } } } : {}),
  };
}

test('adjacent and separated single-device intervals keep exact per-app totals without counting gaps', async t => {
  const { store, time } = await fixture(t);
  await store.ingestBatch([
    interval('mac', 'vscode', base, base + 30_001),
    interval('mac', 'slack', base + 30_001, base + 40_000),
    interval('mac', 'vscode', base + 60_000, base + 90_000),
  ]);
  const measured = await time.measureDay(day, 'UTC');
  assert.equal(measured.totalMeasuredMs, 70_000);
  assert.equal(measured.categories.work, 60_001);
  assert.equal(measured.categories.communication, 9_999);
  const summary = await time.getSummary(day, day, 'UTC');
  assert.deepEqual(summary.topApps, measured.apps);
  assert.deepEqual(summary.categories, measured.categories);
});

test('contained intervals count once, ties favor longer coverage and device filtering precedes attribution', async t => {
  const { store, time } = await fixture(t);
  await store.ingestBatch([
    interval('phone', 'slack', base, base + 20_000),
    interval('mac', 'vscode', base, base + 180_000),
    interval('phone', 'other', base + 60_000, base + 100_000),
  ]);
  const measured = await time.measureDay(day, 'UTC');
  assert.equal(measured.totalMeasuredMs, 180_000);
  assert.equal(measured.categories.work, 180_000);
  const summary = await time.getSummary(day, day, 'UTC');
  assert.equal(summary.totalMeasuredMs, 180_000);
  assert.equal(summary.topApps.length, 1);
  const phone = await time.getSummary(day, day, 'UTC', { deviceFilter: 'PHOne' });
  assert.equal(phone.totalMeasuredMs, 60_000);
  assert.deepEqual(phone.topApps, (await time.measureDay(day, 'UTC', { deviceFilter: 'phone' })).apps);
});

test('interleaved activity and playback have independent unions, including equal endpoints and chained overlaps', async t => {
  const { store, time } = await fixture(t);
  await store.ingestBatch([
    interval('tablet', 'youtube', base + 70_000, base + 130_000),
    interval('phone', 'slack', base + 30_000, base + 90_000),
    interval('mac', 'vscode', base, base + 60_000),
    interval('mac', 'spotify', base, base + 60_000, 'media'),
    interval('phone', 'music', base + 20_000, base + 70_000, 'media'),
    interval('tablet', 'video', base + 20_000, base + 70_000, 'media'),
    interval('phone', 'music', base + 150_000, base + 160_000, 'media'),
  ]);
  const measured = await time.measureDay(day, 'UTC');
  assert.equal(measured.totalMeasuredMs, 130_000);
  assert.equal(measured.mediaPlaybackMs, 80_000);
  assert.deepEqual(measured.apps.map(a => [a.appId, a.durationMs]), [['vscode', 60_000], ['youtube', 40_000], ['slack', 30_000]]);
  const summary = await time.getSummary(day, day, 'UTC');
  assert.equal(summary.totalMediaPlaybackMs, 80_000);
  assert.equal(summary.totalMeasuredMs, 130_000);
  assert.equal(Object.values(summary.categories).reduce((a, b) => a + b, 0), 130_000);
});

test('a midnight-straddling sample is clipped before overlap attribution on both local days', async t => {
  const { store, facts, time } = await fixture(t);
  const midnight = Date.parse(day + 'T16:00:00Z'), tz = 'Asia/Shanghai', next = '2026-11-06';
  await store.ingestBatch([
    interval('mac', 'vscode', midnight - 40_000, midnight + 60_000),
    interval('phone', 'slack', midnight - 20_000, midnight + 80_000),
    interval('phone', 'slack', midnight + 10_000, midnight + 20_000),
    interval('mac', 'music', midnight - 30_000, midnight + 30_000, 'media'),
    interval('phone', 'video', midnight, midnight + 40_000, 'media'),
  ]);
  const slices = await Array.fromAsync(facts.durationFactsByDay({ from: day, to: next, timeZone: tz }));
  assert.ok(slices.filter(f => f.date === next).every(f => Date.parse(f.startAt) >= midnight));
  const summary = await time.getSummary(day, next, tz);
  assert.equal(summary.totalMeasuredMs, 120_000);
  assert.equal(summary.totalMediaPlaybackMs, 70_000);
  for (const [date, active, media] of [[day, 40_000, 30_000], [next, 80_000, 40_000]] as const) {
    const single = await time.measureDay(date, tz);
    assert.equal(single.totalMeasuredMs, active);
    assert.equal(single.mediaPlaybackMs, media);
    assert.deepEqual(summary.days.find(d => d.date === date)?.apps, single.apps);
  }
});

test('a 25-hour fall-back day caps both measured and assigned activity at 24 hours', async t => {
  const { store, time } = await fixture(t);
  const date = '2026-11-01', tz = 'America/Los_Angeles';
  const { afterMs, beforeMs } = localDayUtcBounds(date, date, tz);
  assert.equal(beforeMs - afterMs, 25 * 3_600_000);
  await store.ingestBatch(Array.from({ length: 300 }, (_, i) =>
    interval('mac', 'vscode', afterMs + i * 300_000, afterMs + (i + 1) * 300_000)));
  const summary = await time.getSummary(date, date, tz);
  assert.equal(summary.totalMeasuredMs, 86_400_000);
  assert.equal(summary.categories.work, 86_400_000);
  assert.equal(summary.topApps[0]!.durationMs, 86_400_000);
  assert.equal((await time.measureDay(date, tz)).totalMeasuredMs, 86_400_000);
});

test('override removal restores inference and an equal total from a different device cannot reuse stale apps', async t => {
  const { store, time } = await fixture(t);
  await store.ingestBatch([interval('phone', 'slack', base, base + 60_000), interval('mac', 'vscode', base, base + 60_000)]);
  await time.setOverride('vscode', 'life');
  const measured = await time.measureDay(day, 'UTC');
  assert.equal(measured.categories.life, 60_000);
  const saved = await time.saveInferredDay(measured, new Map([['vscode', 'learning']]), 'Generated', '');
  assert.equal(saved.categories.life, 60_000);
  assert.equal((await time.getSummary(day, day, 'UTC')).categories.life, 60_000);
  assert.equal(await time.deleteOverride('vscode'), true);
  const restored = await time.getSummary(day, day, 'UTC');
  assert.equal(restored.categories.learning, 60_000);
  assert.equal(restored.categories.life, 0);
  const phone = await time.getSummary(day, day, 'UTC', { deviceFilter: 'phone' });
  assert.equal(phone.categories.communication, 60_000);
  assert.equal(phone.topApps[0]!.appId, 'slack');
});
