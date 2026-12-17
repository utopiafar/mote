import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalIngestEnvelopeSchema,
  effectiveContentTimeMs,
  isHistoricalContentBackfill,
  MODIFIED_AT_EARLIER_THRESHOLD_MS,
  parseCallRecordingFilename,
  resolveCaptureEventTime,
} from '../dist/index.js';

const baseEnvelope = {
  sourceId: 'generated-source-1',
  sourceKind: 'custom.plugin-provider',
  externalId: 'ext-1',
  revision: 'rev-1',
  deviceId: 'device-1',
  platform: 'macos',
  observedAt: '2026-10-10T10:00:00.000Z',
  title: 'Generated item',
  text: 'Generated body',
};

test('CanonicalIngestEnvelope accepts all 4 modalities with open sourceKind and bounded providerMeta', () => {
  const cases = [
    { ...baseEnvelope, modality: 'event', event: { kind: 'calendar', start: '2026-10-10T09:00:00.000Z' } },
    { ...baseEnvelope, modality: 'document', document: { path: '/notes/a.md', contentRole: 'authored' } },
    {
      ...baseEnvelope,
      modality: 'conversation',
      conversation: {
        threadId: 'thread-1',
        provider: 'antigravity',
        appendOnly: true,
        turns: [{ id: 't1', speakerRole: 'owner', text: 'Hello' }],
      },
    },
    {
      ...baseEnvelope,
      modality: 'blob',
      blob: {
        assetHash: 'a'.repeat(64),
        sizeBytes: 1234,
        mimeType: 'audio/m4a',
        transcript: { text: 'Pre-provided transcript', language: 'en' },
      },
    },
  ];
  for (const input of cases) {
    const parsed = canonicalIngestEnvelopeSchema.parse({ ...input, providerMeta: { key: 'val', nested: [1, true, null] } });
    assert.equal(parsed.modality, input.modality);
    assert.equal(parsed.sourceKind, 'custom.plugin-provider');
  }
});

test('CanonicalIngestEnvelope rejects prototype pollution and oversized providerMeta', () => {
  const polluted = JSON.parse('{"__proto__":{"polluted":true}}');
  assert.equal(canonicalIngestEnvelopeSchema.safeParse({ ...baseEnvelope, modality: 'document', providerMeta: polluted }).success, false);
  assert.equal(canonicalIngestEnvelopeSchema.safeParse({ ...baseEnvelope, modality: 'document', providerMeta: { constructor: {} } }).success, false);
  assert.equal(canonicalIngestEnvelopeSchema.safeParse({ ...baseEnvelope, modality: 'document', providerMeta: { big: 'x'.repeat(33_000) } }).success, false);
  assert.equal(canonicalIngestEnvelopeSchema.safeParse({ ...baseEnvelope, modality: 'document', sourceKind: 'INVALID' }).success, false);
});

test('parseCallRecordingFilename handles MIUI/ColorOS, shortcode, and dated patterns deterministically', () => {
  const miui = parseCallRecordingFilename('Alice(13800138000)_20260501143022.mp3');
  assert.equal(miui.isCallRecording, true);
  assert.equal(miui.contactName, 'Alice');
  assert.equal(miui.phoneNumber, '13800138000');
  assert.equal(miui.localTimestamp, '2026-05-01T14:30:22');
  assert.equal(miui.isServiceNumber, false);

  const service = parseCallRecordingFilename('10086_20260501143022.m4a');
  assert.equal(service.isCallRecording, true);
  assert.equal(service.isServiceNumber, true);
  assert.equal(service.localTimestamp, '2026-05-01T14:30:22');

  const spaced = parseCallRecordingFilename('Bob_2026-05-01 09-15-00.wav');
  assert.equal(spaced.isCallRecording, true);
  assert.equal(spaced.contactName, 'Bob');
  assert.equal(spaced.localTimestamp, '2026-05-01T09:15:00');
});

test('resolveCaptureEventTime unifies precedence: explicit > filename > modifiedAt (>= 60s) > unknown', () => {
  const capturedAt = '2026-10-10T10:00:00.000Z';
  assert.equal(MODIFIED_AT_EARLIER_THRESHOLD_MS, 60_000);

  // Explicit recordedAt wins over filename and modifiedAt
  const explicit = resolveCaptureEventTime({
    capturedAt,
    windowTitle: 'Alice(13800138000)_20260501143022.mp3',
    provenance: {
      modifiedAt: '2026-04-01T00:00:00.000Z',
      document: { recordedAt: '2026-06-01T08:00:00.000Z' },
    },
  });
  assert.equal(explicit.basis, 'recorded');
  assert.equal(explicit.start, '2026-06-01T08:00:00.000Z');

  // Call recording filename wins over modifiedAt
  const fromFile = resolveCaptureEventTime({
    capturedAt,
    source: 'file',
    windowTitle: 'Alice(13800138000)_20260501143022.mp3',
    mime: 'audio/mpeg',
    provenance: {
      modifiedAt: '2026-04-01T00:00:00.000Z',
      metadata: { file: { deviceTimeZone: 'UTC' } },
    },
  });
  assert.equal(fromFile.basis, 'inferred');
  assert.equal(fromFile.start, '2026-05-01T14:30:22.000Z');

  // modifiedAt >= 60s earlier is inferred (file.modifiedAt)
  const earlier = resolveCaptureEventTime({
    capturedAt,
    source: 'file',
    windowTitle: 'quarterly-report.pdf',
    provenance: { modifiedAt: '2026-10-09T12:00:00.000Z' },
  });
  assert.equal(earlier.basis, 'inferred');
  assert.equal(earlier.source, 'file.modifiedAt');
  assert.equal(earlier.start, '2026-10-09T12:00:00.000Z');

  // Newly copied file modifiedAt < 60s earlier stays unknown
  const freshCopy = resolveCaptureEventTime({
    capturedAt,
    source: 'file',
    windowTitle: 'quarterly-report.pdf',
    provenance: { modifiedAt: '2026-10-10T09:59:30.000Z' },
  });
  assert.equal(freshCopy.basis, 'unknown');
  assert.equal(freshCopy.start, null);
  assert.equal(freshCopy.effectiveAt, capturedAt);

  // effectiveContentTimeMs and isHistoricalContentBackfill agree with resolveCaptureEventTime
  const ms = effectiveContentTimeMs({
    contentAt: capturedAt,
    ingestedAt: capturedAt,
    modifiedAt: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(ms, Date.parse('2026-01-01T00:00:00.000Z'));
  assert.equal(isHistoricalContentBackfill({ contentAt: capturedAt, ingestedAt: capturedAt, modifiedAt: '2026-01-01T00:00:00.000Z' }, 86_400_000), true);
  assert.equal(isHistoricalContentBackfill({ contentAt: capturedAt, ingestedAt: capturedAt, modifiedAt: '2026-10-10T09:59:30.000Z' }, 86_400_000), false);
});
