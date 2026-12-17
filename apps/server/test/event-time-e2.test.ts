import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveCaptureEventTime } from '@mote/shared';
import { EvidenceStore } from '../src/evidence-store.js';
import { FactStreamReader } from '../src/fact-stream.js';
import { initializeReadModels } from '../src/read-models.js';
import { MemoryStore, openMemoryRecords } from '../src/memory.js';
import { normalizeModelEventTime } from '../src/memory-validation.js';
import { ClimateMapStore } from '../src/plugins/climate-map/store.js';
import { createMoteContextPort } from '../src/plugins/plugin-context-service.js';
import { PluginStorageEngine } from '../src/plugins/plugin-storage.js';

function makeTempStore(t: test.TestContext): EvidenceStore {
  const dir = mkdtempSync(join(tmpdir(), 'mote-e2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new EvidenceStore(dir, { dbPath: join(dir, 'evidence.db') });
  t.after(() => store.close());
  return store;
}

test('resolveCaptureEventTime resolves document.inferredAt, originalMetadata hints, and call-recording filenames without violating explicit dates', () => {
  const importedAt = '2026-03-20T09:00:00.000Z';

  // 1. Explicit document.inferredAt
  const explicitInferred = resolveCaptureEventTime({
    source: 'file',
    capturedAt: importedAt,
    provenance: {
      document: {
        timeBasis: 'unknown',
        inferredAt: '2025-11-05T12:00:00.000Z',
        inferredPrecision: 'day',
        inferredBasis: 'filename',
      },
    },
  });
  assert.equal(explicitInferred.basis, 'inferred');
  assert.equal(explicitInferred.precision, 'day');
  assert.equal(explicitInferred.effectiveAt, '2025-11-05T12:00:00.000Z');
  assert.equal(explicitInferred.source, 'filename');

  // 2. originalMetadata.inferredDate fallback (month precision)
  const metaMonth = resolveCaptureEventTime({
    source: 'file',
    capturedAt: importedAt,
    provenance: {
      document: {
        timeBasis: 'unknown',
        originalMetadata: { inferredDate: '2024-08' },
      },
    },
  });
  assert.equal(metaMonth.basis, 'inferred');
  assert.equal(metaMonth.precision, 'month');
  assert.equal(metaMonth.effectiveAt, '2024-08-15T12:00:00.000Z');

  // 3. Call recording filename WITH deviceTimeZone -> instant precision
  const callWithTz = resolveCaptureEventTime({
    source: 'file',
    capturedAt: importedAt,
    windowTitle: '13800138000_20250410193022.mp3',
    provenance: {
      mimeType: 'audio/mpeg',
      metadata: { file: { deviceTimeZone: 'Asia/Shanghai' } },
      document: { timeBasis: 'unknown', path: '/MIUI/sound_recorder/call_rec/13800138000_20250410193022.mp3' },
    },
  });
  assert.equal(callWithTz.basis, 'inferred');
  assert.equal(callWithTz.precision, 'instant');
  assert.equal(callWithTz.effectiveAt, '2025-04-10T11:30:22.000Z'); // 19:30:22+08:00
  assert.equal(callWithTz.source, 'filename.call_recording');

  // 4. Call recording filename WITHOUT deviceTimeZone -> day precision at 12:00Z (does not guess offset)
  const callNoTz = resolveCaptureEventTime({
    source: 'file',
    capturedAt: importedAt,
    provenance: {
      mimeType: 'audio/m4a',
      document: { timeBasis: 'unknown', path: '/Recordings/CallRecord_2025-04-10_19-30-22.m4a' },
    },
  });
  assert.equal(callNoTz.basis, 'inferred');
  assert.equal(callNoTz.precision, 'day');
  assert.equal(callNoTz.effectiveAt, '2025-04-10T12:00:00.000Z');

  // 5. Non-audio document with date in filename stays unknown unless explicitly inferred
  const plainDoc = resolveCaptureEventTime({
    source: 'file',
    capturedAt: importedAt,
    windowTitle: 'report_20250410_193022.pdf',
    provenance: {
      mimeType: 'application/pdf',
      document: { timeBasis: 'unknown', path: '/docs/report_20250410_193022.pdf' },
    },
  });
  assert.equal(plainDoc.basis, 'unknown');
  assert.equal(plainDoc.effectiveAt, importedAt);

  // 6. Explicit recordedAt always beats inferredAt and filename
  const explicitRecorded = resolveCaptureEventTime({
    source: 'file',
    capturedAt: importedAt,
    provenance: {
      mimeType: 'audio/mpeg',
      document: {
        timeBasis: 'recorded',
        recordedAt: '2025-05-01T08:00:00.000Z',
        inferredAt: '2025-04-10T12:00:00.000Z',
        path: '/call_rec/13800138000_20250410193022.mp3',
      },
    },
  });
  assert.equal(explicitRecorded.basis, 'recorded');
  assert.equal(explicitRecorded.effectiveAt, '2025-05-01T08:00:00.000Z');
});

test('initializeReadModels idempotently upgrades previously unknown call-recording captures to inferred', t => {
  const store = makeTempStore(t);
  const id = randomUUID();
  const capturedAt = '2026-03-20T09:00:00.000Z';
  const payload = {
    id,
    deviceId: 'phone-1',
    deviceName: 'Phone',
    platform: 'android',
    source: 'file',
    appId: 'mote.file',
    appName: 'Files',
    windowTitle: 'CallRecord_2025-04-10_19-30-22.m4a',
    capturedAt,
    receivedAt: capturedAt,
    durationMs: 0,
    ocrText: 'Call transcript discussing Q2 launch',
    privacy: { excluded: false, redacted: false, mode: 'none', collection: 'content' },
    provenance: {
      sourceId: 'src-rec',
      externalId: 'rec-1',
      revision: 'r1',
      layer: 'original',
      mimeType: 'audio/m4a',
      metadata: { file: { deviceTimeZone: 'Asia/Shanghai' } },
      document: { timeBasis: 'unknown', path: '/Recordings/CallRecord_2025-04-10_19-30-22.m4a' },
    },
  };
  store.db.prepare(
    'INSERT INTO captures(id, device_id, captured_at, received_at, json, fingerprint, blob_hash, mime, index_status) VALUES(?,?,?,?,?,?,?,?,?)',
  ).run(id, 'phone-1', capturedAt, capturedAt, JSON.stringify(payload), `fp-${id}`, null, 'audio/m4a', 'indexed');

  // Simulate pre-E2 state where row had event_time_basis='unknown' and context_at=capturedAt
  store.db.prepare("UPDATE captures SET context_at=?, context_end=?, event_time_basis='unknown' WHERE id=?").run(capturedAt, capturedAt, id);

  initializeReadModels(store.db);

  const row = store.db.prepare('SELECT context_at, event_time_basis FROM captures WHERE id=?').get(id) as { context_at: string; event_time_basis: string };
  assert.equal(row.event_time_basis, 'inferred');
  assert.equal(row.context_at, '2025-04-10T11:30:22.000Z');
});

test('Memory independent eventTime normalizes partial precisions, supports overlap queries without weakening strict disclosure after/before, and places memories accurately in Climate Map', async t => {
  const store = makeTempStore(t);
  const memories: MemoryStore = openMemoryRecords(store);

  // Verify partial precision normalization
  assert.deepEqual(normalizeModelEventTime('2024', 'Asia/Shanghai'), {
    start: '2024-07-01T12:00:00.000Z',
    precision: 'year',
    basis: 'occurred',
  });
  assert.deepEqual(normalizeModelEventTime('2025-06', 'Asia/Shanghai'), {
    start: '2025-06-15T12:00:00.000Z',
    precision: 'month',
    basis: 'occurred',
  });
  assert.deepEqual(normalizeModelEventTime({ start: '2026-03-08', end: '2026-03-10', basis: 'occurred' }, 'Asia/Shanghai'), {
    start: '2026-03-08T00:00:00+08:00',
    end: '2026-03-10T00:00:00+08:00',
    precision: 'range',
    basis: 'occurred',
  });

  // Insert two original captures on different dates
  const insertCap = (at: string, text: string, extra?: Record<string, unknown>) => {
    const id = randomUUID();
    const record = {
      id,
      deviceId: 'mac-1',
      deviceName: 'Mac',
      platform: 'macos',
      source: 'note',
      appId: 'mote.note',
      appName: 'Notes',
      windowTitle: 'Journal',
      capturedAt: at,
      receivedAt: at,
      durationMs: 0,
      ocrText: text,
      privacy: { excluded: false, redacted: false, mode: 'none', collection: 'content' },
      ...extra,
    };
    store.db.prepare(
      'INSERT INTO captures(id, device_id, captured_at, received_at, json, fingerprint, blob_hash, mime, index_status) VALUES(?,?,?,?,?,?,?,?,?)',
    ).run(id, 'mac-1', at, at, JSON.stringify(record), `fp-${id}`, null, null, 'indexed');
    return id;
  };

  const capMar01 = insertCap('2026-03-01T04:00:00.000Z', 'Started planning the spring mountain hike.');
  const capMar15 = insertCap('2026-03-15T04:00:00.000Z', 'Retrospective note: we actually hiked the ridge on March 8th and felt energized.');
  const capInferred = insertCap('2026-03-20T09:00:00.000Z', 'Imported diary entry about rainy autumn reading.', {
    source: 'file',
    windowTitle: '2026-03-04-diary.md',
    provenance: {
      sourceId: 'src-import',
      externalId: 'doc-1',
      revision: 'r1',
      layer: 'original',
      mimeType: 'text/markdown',
      document: {
        timeBasis: 'unknown',
        inferredAt: '2026-03-04T12:00:00.000Z',
        inferredPrecision: 'day',
        inferredBasis: 'filename',
      },
    },
  });

  // Extract Memory 1: independent eventTime (Mar 8) decoupled from validFrom (Mar 15)
  const m1 = memories.extract({
    runId: 'run-e2-1',
    answer: JSON.stringify({
      memories: [{
        title: 'Spring ridge hike',
        statement: `Owner hiked the ridge on March 8th and felt energized. [${capMar15}]`,
        uncertainty: '',
        kind: 'episodic',
        eventTime: { start: '2026-03-08', precision: 'day', basis: 'occurred' },
        validFrom: '2026-03-15T04:00:00.000Z',
        admission: { layer: 'memory', reason: 'Personal milestone', scope: 'Owner outdoor trips', attribution: 'user' },
        evidence: [{ id: capMar15, quote: 'we actually hiked the ridge on March 8th and felt energized.' }],
      }],
    }),
    citations: [{ id: capMar15, capturedAt: '2026-03-15T04:00:00.000Z', source: 'note', title: 'Journal' }],
    usage: { model: 'test-model' },
  }, 'test-model', { timeZone: 'Asia/Shanghai', at: '2026-03-15T05:00:00.000Z' }).items[0]!;
  memories.publish(m1.id, m1.version, '2026-03-15T05:01:00.000Z');

  // Extract Memory 2: multi-evidence memory spanning Mar 1 and Mar 15 (no explicit eventTime)
  const m2 = memories.extract({
    runId: 'run-e2-2',
    answer: JSON.stringify({
      memories: [{
        title: 'Spring hike journey',
        statement: `Planned on March 1 [${capMar01}] and reviewed on March 15 [${capMar15}].`,
        uncertainty: '',
        kind: 'episodic',
        admission: { layer: 'memory', reason: 'Trip arc', scope: 'Owner outdoor trips', attribution: 'user' },
        evidence: [
          { id: capMar01, quote: 'Started planning the spring mountain hike.' },
          { id: capMar15, quote: 'we actually hiked the ridge on March 8th' },
        ],
      }],
    }),
    citations: [
      { id: capMar01, capturedAt: '2026-03-01T04:00:00.000Z', source: 'note', title: 'Journal' },
      { id: capMar15, capturedAt: '2026-03-15T04:00:00.000Z', source: 'note', title: 'Journal' },
    ],
    usage: { model: 'test-model' },
  }, 'test-model', { timeZone: 'Asia/Shanghai', at: '2026-03-15T05:05:00.000Z' }).items[0]!;
  memories.publish(m2.id, m2.version, '2026-03-15T05:06:00.000Z');

  // Extract Memory 3: derived from inferredAt capture
  const m3 = memories.extract({
    runId: 'run-e2-3',
    answer: JSON.stringify({
      memories: [{
        title: 'Rainy autumn reading',
        statement: `Enjoyed rainy autumn reading [${capInferred}].`,
        uncertainty: 'Date inferred from filename.',
        kind: 'episodic',
        admission: { layer: 'memory', reason: 'Reading habit', scope: 'Personal', attribution: 'user' },
        evidence: [{ id: capInferred, quote: 'Imported diary entry about rainy autumn reading.' }],
      }],
    }),
    citations: [{ id: capInferred, capturedAt: '2026-03-20T09:00:00.000Z', source: 'file', title: '2026-03-04-diary.md' }],
    usage: { model: 'test-model' },
  }, 'test-model', { timeZone: 'Asia/Shanghai', at: '2026-03-20T09:05:00.000Z' }).items[0]!;
  memories.publish(m3.id, m3.version, '2026-03-20T09:06:00.000Z');

  // Verify stored SQLite event columns
  const m1Row = store.db.prepare('SELECT event_start, event_end, event_time_basis FROM memories WHERE id=?').get(m1.id) as { event_start: string; event_end: string; event_time_basis: string };
  assert.equal(m1Row.event_start, '2026-03-07T16:00:00.000Z'); // 2026-03-08T00:00:00+08:00
  assert.equal(m1Row.event_time_basis, 'occurred');

  const m3Row = store.db.prepare('SELECT event_start, event_time_basis FROM memories WHERE id=?').get(m3.id) as { event_start: string; event_time_basis: string };
  assert.equal(m3Row.event_start, '2026-03-04T12:00:00.000Z');
  assert.equal(m3Row.event_time_basis, 'inferred');

  // Overlap query (eventAfter / eventBefore) finds m2 across the middle of its Mar 1 .. Mar 15 span
  const overlap = memories.page({ includeHistory: true, eventAfter: '2026-03-05T00:00:00.000Z', eventBefore: '2026-03-06T00:00:00.000Z' });
  assert.ok(overlap.items.some(item => item.id === m2.id), 'eventAfter/eventBefore overlap finds multi-evidence memory spanning the window');
  assert.ok(!overlap.items.some(item => item.id === m1.id), 'm1 on Mar 8 does not match Mar 5 window');

  // Strict disclosure query (after / before) still rejects m2 because Mar 1 evidence is outside [Mar 5, Mar 16)
  const strict = memories.page({ includeHistory: true, after: '2026-03-05T00:00:00.000Z', before: '2026-03-16T00:00:00.000Z' });
  assert.ok(!strict.items.some(item => item.id === m2.id), 'strict after/before still enforces ALL-evidence containment for disclosure security');
  assert.ok(strict.items.some(item => item.id === m1.id), 'm1 whose sole evidence is Mar 15 satisfies strict window');

  // Overview projection includes eventTime and eventTimeBasis
  const m1Overview = strict.items.find(item => item.id === m1.id);
  assert.equal(m1Overview.eventTimeBasis, 'occurred');
  assert.equal(m1Overview.eventTime?.precision, 'day');

  // Climate Map places inferred file + inferred memory on 2026-03-04 (not import date 2026-03-20),
  // and places m1 on 2026-03-08 (via independent eventTime, despite validFrom 2026-03-15)!
  const climate = new ClimateMapStore(
    new PluginStorageEngine(store.db).scope('mote.climate-map'),
    createMoteContextPort({ db: store.db, facts: new FactStreamReader(store), defaultTimeZone: () => 'Asia/Shanghai' }),
  );
  const mar04 = await climate.getDay('2026-03-04', 'Asia/Shanghai');
  assert.ok(mar04.evidence.some(e => e.ref === `capture:${capInferred}` && e.timeBasis === 'inferred'), 'inferred file appears on 2026-03-04 with inferred basis');
  assert.ok(mar04.evidence.some(e => e.ref === `memory:${m3.id}` && e.timeBasis === 'inferred'), 'memory from inferred file appears on 2026-03-04 with inferred basis');

  const mar20 = await climate.getDay('2026-03-20', 'Asia/Shanghai');
  assert.ok(!mar20.evidence.some(e => e.ref === `capture:${capInferred}`), 'inferred file does not pile onto import day 2026-03-20');

  const mar08 = await climate.getDay('2026-03-08', 'Asia/Shanghai');
  assert.ok(mar08.evidence.some(e => e.ref === `memory:${m1.id}` && e.timeBasis === 'occurred'), 'memory with independent eventTime appears on 2026-03-08');
});
