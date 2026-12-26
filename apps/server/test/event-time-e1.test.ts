import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveCaptureEventTime } from '@mote/shared';
import { EvidenceStore } from '../src/evidence-store.js';
import { insertMemoryRow } from '../src/memory-storage-schema.js';
import { FactStreamReader } from '../src/fact-stream.js';
import { createClimateMapPlugin } from '../src/plugins/climate-map/index.js';
import { createSpendingLedgerPlugin } from '../src/plugins/spending-ledger/index.js';
import { createTimeAllocationPlugin } from '../src/plugins/time-allocation/index.js';
import { localDayUtcBounds, splitIntervalByLocalDay } from '../src/plugins/insight-dates.js';

test('E1-01 resolveCaptureEventTime separates scheduled calendar, recorded, observed, and unknown imports', () => {
  const cal = resolveCaptureEventTime({
    capturedAt: '2026-12-16T02:00:00Z',
    source: 'calendar',
    provenance: { calendar: { start: '2026-12-10T06:00:00Z', end: '2026-12-10T07:00:00Z', allDay: false } },
  });
  assert.equal(cal.basis, 'scheduled');
  assert.equal(cal.start, '2026-12-10T06:00:00.000Z');
  assert.equal(cal.end, '2026-12-10T07:00:00.000Z');
  assert.equal(cal.effectiveAt, '2026-12-10T06:00:00.000Z');

  const undated = resolveCaptureEventTime({
    capturedAt: '2026-12-16T02:00:00Z',
    source: 'file',
    provenance: { document: { timeBasis: 'unknown', contentRole: 'other' } },
  });
  assert.equal(undated.basis, 'unknown');
  assert.equal(undated.start, null);
  assert.equal(undated.end, null);
  assert.equal(undated.effectiveAt, '2026-12-16T02:00:00.000Z');

  const liveNote = resolveCaptureEventTime({
    capturedAt: '2026-12-16T02:00:00Z',
    source: 'note',
  });
  assert.equal(liveNote.basis, 'observed');
  assert.equal(liveNote.start, '2026-12-16T02:00:00.000Z');
});

test('E1-02 Climate Map attributes calendar events, historical expired memories by event time, and bounds undated imports', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-e1-climate-'));
  const store = await openTestStore(dir);

  const plugin = createClimateMapPlugin({
    store,
    owner: () => {},
    isModelConfigured: () => false,
    defaultTimeZone: () => 'Asia/Shanghai',
  });
  t.after(async () => { try { await plugin.close(); } finally { await store.close(); rmSync(dir, { recursive: true, force: true }); } });
  await plugin.build.enable();

  const insertCapture = async (capturedAt: string, payload: Record<string, unknown>) => {
    const id = randomUUID();
    const { provenance, ...fields } = payload;
    await store.ingest({
      id, deviceId: 'fixture-dev', deviceName: 'Fixture', platform: 'macos', capturedAt, durationMs: 0, ...fields,
      ...(provenance ? { provenance: { sourceId: 'fixture-source', externalId: id, revision: '1', layer: 'original', ...provenance } } : {}),
    });
    return id;
  };

  // 1. Calendar synced on Dec 16 for a Dec 10 meeting -> must index under Dec 10 with basis='scheduled'
  const calId = await insertCapture('2026-12-16T02:00:00.000Z', {
    source: 'calendar',
    windowTitle: 'Architecture Review',
    ocrText: 'Reviewed roadmap milestones',
    privacy: { excluded: false, collection: 'content' },
    provenance: { calendar: { start: '2026-12-10T06:00:00.000Z', end: '2026-12-10T07:00:00.000Z', allDay: false } },
  });
  const calRow = await store.db.get('SELECT context_at, context_end, event_time_basis FROM items WHERE id = $1', [calId]) as { context_at: Date; context_end: Date; event_time_basis: string };
  assert.equal(calRow.context_at.toISOString(), '2026-12-10T06:00:00.000Z');
  assert.equal(calRow.context_end.toISOString(), '2026-12-10T07:00:00.000Z');
  assert.equal(calRow.event_time_basis, 'scheduled');

  // 2. Historical memory extracted on Dec 16 about Nov 20 event, with validUntil already expired before Dec 16
  const recordingId = await insertCapture('2026-12-16T01:00:00.000Z', {
    source: 'file', ocrText: 'Generated evidence for Nov 20 sprint launch',
    provenance: { document: { recordedAt: '2026-11-20T05:00:00.000Z', timeBasis: 'recorded', contentRole: 'transcript' } },
  });
  const memId = randomUUID();
  await insertMemoryRow(
    store.db,
    memId,
    '2026-12-16T08:00:00.000Z',
    {
      id: memId,
      title: 'Nov 20 sprint launch',
      statement: 'Shipped milestone cleanly on Nov 20',
      status: 'published',
      validUntil: '2026-12-01T00:00:00.000Z',
      evidence: [{ id: recordingId, capturedAt: '2026-12-16T01:00:00.000Z', recordedAt: '2026-11-20T05:00:00.000Z', timeBasis: 'recorded' }],
    } as any,
  );

  // 3. Bulk undated imports (30 files) added on Dec 16 + 2 real notes on Dec 16
  for (let i = 0; i < 30; i++) {
    await insertCapture(new Date(Date.parse('2026-12-16T01:00:00.000Z') + i * 1000).toISOString(), {
      source: 'file',
      windowTitle: `Old imported PDF ${i}`,
      ocrText: `Historical archive text ${i}`,
      privacy: { excluded: false, collection: 'content' },
      provenance: { document: { timeBasis: 'unknown', contentRole: 'other' } },
    });
  }
  for (let i = 0; i < 2; i++) {
    await insertCapture(new Date(Date.parse('2026-12-16T11:00:00.000Z') + i * 60_000).toISOString(), {
      source: 'note',
      windowTitle: `Real daily note ${i}`,
      ocrText: `Actual reflection on Dec 16 #${i}`,
      privacy: { excluded: false, collection: 'content' },
    });
  }

  const allOn = { notes: true, chat: true, calendar: true, recordings: true, captures: true, memories: true };

  // Calendar event lands on Dec 10, not Dec 16
  const dec10 = await plugin.store.gatherDayContext('2026-12-10', 'Asia/Shanghai', allOn);
  assert.equal(dec10.evidence.length, 1);
  assert.equal(dec10.evidence[0]!.kind, 'calendar');
  assert.equal(dec10.evidence[0]!.timeBasis, 'scheduled');

  // Historical expired memory lands on Nov 20 (event time), NOT Dec 16 (extraction time)
  const nov20 = await plugin.store.gatherDayContext('2026-11-20', 'Asia/Shanghai', { ...allOn, recordings: false });
  assert.equal(nov20.evidence.length, 1);
  assert.equal(nov20.evidence[0]!.kind, 'memory');

  const withRecording = await plugin.store.gatherDayContext('2026-11-20', 'Asia/Shanghai', allOn);
  assert.deepEqual(withRecording.evidence.map(item => item.kind).sort(), ['memory', 'recording']);
  assert.equal(withRecording.evidence.find(item => item.kind === 'memory')?.ref, nov20.evidence[0]!.ref);

  // Dec 16: real notes are preserved, undated imports are bounded (<= 8) & tagged, calendar/memory did NOT pile onto Dec 16
  const dec16 = await plugin.store.gatherDayContext('2026-12-16', 'Asia/Shanghai', allOn);
  assert.equal(dec16.evidence.filter(e => e.kind === 'note').length, 2, 'real notes are never crowded out by bulk undated imports');
  assert.equal(dec16.evidence.filter(e => e.kind === 'calendar').length, 0, 'Dec 10 calendar does not leak onto Dec 16 sync day');
  assert.equal(dec16.evidence.filter(e => e.kind === 'memory').length, 0, 'Nov 20 memory does not pile onto Dec 16 extraction day');
  const undatedEvidence = dec16.evidence.filter(e => e.timeBasis === 'unknown');
  assert.equal(undatedEvidence.length, 8, 'undated imports are bounded separately');
  assert.ok(dec16.promptLines.some(l => l.includes('[added on this date, original event date unknown]')), 'undated prompt lines are explicitly annotated');
});

test('E1-03 FactStreamReader eliminates 400-row morning truncation and splits midnight-spanning durations accurately', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-e1-facts-'));
  const store = await openTestStore(dir);

  const facts = new FactStreamReader(store);
  const spending = createSpendingLedgerPlugin({ store, facts, owner: () => {}, isModelConfigured: () => false });
  const timeAlloc = createTimeAllocationPlugin({ store, facts, owner: () => {}, isModelConfigured: () => false });
  t.after(async () => {
    try { await Promise.all([spending.close(), timeAlloc.close()]); }
    finally { await store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  await spending.build.enable();
  await timeAlloc.build.enable();

  const tz = 'Asia/Shanghai';
  // Insert 420 distinct morning screen captures on 2026-12-10 (01:00–08:00 CST = 17:00 Dec 9–00:00 Dec 10 UTC)
  // Plus 20 previous-evening captures on 2026-12-09 (22:00 CST)
  // Plus 1 late-evening payment notification on 2026-12-10 (21:30 CST = 13:30 UTC)
  const insert = async (capturedAt: string, payload: Record<string, unknown>) => {
    const id = randomUUID();
    await store.ingest({ id, deviceId: 'mac-1', deviceName: 'Mac', platform: 'macos', capturedAt, durationMs: 0,
      privacy: { excluded: false, redacted: false, mode: 'none', collection: 'content' }, ...payload });
    return id;
  };

  for (let i = 0; i < 20; i++) {
    const at = new Date(Date.parse('2026-12-09T14:00:00.000Z') + i * 60_000).toISOString(); // Dec 9 22:00 CST
    await insert(at, { source: 'screen', appId: 'com.prev', appName: 'PrevApp', ocrText: `Prev evening screen ${i}` });
  }
  for (let i = 0; i < 420; i++) {
    const at = new Date(Date.parse('2026-12-09T17:00:00.000Z') + i * 60_000).toISOString(); // Dec 10 01:00..07:59 CST
    await insert(at, { source: 'screen', appId: 'com.morning', appName: 'MorningApp', ocrText: `Distinct morning screen ${i}` });
  }
  const eveningPayId = await insert('2026-12-10T13:30:00.000Z', {
    source: 'notification',
    appId: 'com.sankuai.meituan',
    appName: 'Meituan',
    ocrText: '',
    metadata: {
      version: 1,
      observedAt: '2026-12-10T13:30:00.000Z',
      collector: { method: 'accessibility' }, observation: { sessionId: randomUUID(), elapsedRealtimeMs: 1000 },
      notification: { action: 'posted', notificationKey: 'a'.repeat(64), postedAt: '2026-12-10T13:30:00.000Z', ongoing: false, groupSummary: false, title: 'Payment Confirmed', text: 'Paid ¥68.00 for Dinner' },
    },
  });

  const spendingFacts = await spending.store.gatherDayFacts('2026-12-10', tz);
  assert.ok(spendingFacts.some(f => f.id === eveningPayId), 'evening payment at 21:30 is preserved despite 420 morning screens');
  assert.ok(!spendingFacts.some(f => f.appId === 'com.prev'), 'previous evening captures never bleed into Dec 10');

  // Midnight-spanning activity stateSeries in Asia/Shanghai:
  // 2026-12-10 23:50 CST (15:50 UTC) .. 2026-12-11 00:20 CST (16:20 UTC) = 6 x 5-minute samples (10m on Dec 10, 20m on Dec 11)
  const samples = [
    { at: '2026-12-10T15:55:00.000Z', durationMs: 300_000 }, // 23:50-23:55 Dec 10
    { at: '2026-12-10T16:00:00.000Z', durationMs: 300_000 }, // 23:55-00:00 Dec 10
    { at: '2026-12-10T16:05:00.000Z', durationMs: 300_000 }, // 00:00-00:05 Dec 11
    { at: '2026-12-10T16:10:00.000Z', durationMs: 300_000 }, // 00:05-00:10 Dec 11
    { at: '2026-12-10T16:15:00.000Z', durationMs: 300_000 }, // 00:10-00:15 Dec 11
    { at: '2026-12-10T16:20:00.000Z', durationMs: 300_000 }, // 00:15-00:20 Dec 11
  ];
  await insert(samples[0]!.at, {
    source: 'activity',
    appId: 'com.microsoft.VSCode',
    appName: 'VS Code',
    durationMs: 300_000,
    ocrText: '',
    privacy: { excluded: false, redacted: false, mode: 'none', collection: 'activity' },
    stateSeries: { version: 1, samples },
  });

  const dec10Measured = await timeAlloc.store.measureDay('2026-12-10', tz);
  const dec11Measured = await timeAlloc.store.measureDay('2026-12-11', tz);
  assert.equal(dec10Measured.totalMeasuredMs, 600_000, '10 minutes credited to Dec 10');
  assert.equal(dec11Measured.totalMeasuredMs, 1_200_000, '20 minutes credited to Dec 11');

  const summary = await timeAlloc.store.getSummary('2026-12-10', '2026-12-11', tz);
  assert.equal(summary.totalMeasuredMs, 1_800_000);
  assert.equal(summary.days.find(d => d.date === '2026-12-10')?.totalMeasuredMs, dec10Measured.totalMeasuredMs);
  assert.equal(summary.days.find(d => d.date === '2026-12-11')?.totalMeasuredMs, dec11Measured.totalMeasuredMs);

  // Verify DST-aware localDayUtcBounds & splitIntervalByLocalDay for US spring-forward day (23 hours)
  const springForward = localDayUtcBounds('2026-03-08', '2026-03-08', 'America/Los_Angeles');
  assert.equal(springForward.beforeMs - springForward.afterMs, 23 * 3600_000, 'spring-forward day is exactly 23 hours');
  const split = splitIntervalByLocalDay(Date.parse('2026-12-10T15:50:00.000Z'), Date.parse('2026-12-10T16:20:00.000Z'), tz);
  assert.deepEqual(split, [
    { date: '2026-12-10', durationMs: 600_000 },
    { date: '2026-12-11', durationMs: 1_200_000 },
  ]);
});
