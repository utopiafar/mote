import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EvidenceStore as Store, sha256 } from '../src/evidence-store.js';
import { SourceStore } from '../src/sources.js';
import { FileStore, type FileRevision } from '../src/files.js';
import { IngressService } from '../src/ingress.js';
import { IngestPipeline } from '../src/ingest-pipeline.js';
import { FileProcessing } from '../src/file-processing.js';
import { FactStreamReader } from '../src/fact-stream.js';
import { ContextReadService } from '../src/context-read-service.js';
import { createMoteContextPort } from '../src/plugins/plugin-context-service.js';
import { testScope } from './fixtures/plugin-scope.js';

function makeDir(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'mote-ingest-conv-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('T3-3-01 IngressService converges capture, note, sourceItem (coding + calendar + cloud recording), and file commits into v2 items', async t => {
  const dir = makeDir(t);
  const store = new Store(dir);
  t.after(() => store.close());
  const sources = new SourceStore(store);
  const files = new FileStore(store, sources);
  const ingress = new IngressService(store, sources, files);
  const reader = new ContextReadService(store.db);

  for (const kind of ['google-calendar', 'lark', 'feishu-recordings']) {
    try { sources.capabilities.register(kind, { lifecycle: 'continuous', discovery: 'explicit-selection', listening: 'polling', readOriginal: 'none', synchronization: 'push-only', externalWrite: false }); } catch { /* already registered */ }
  }
  sources.register({ id: 'src-coding', name: 'Coding', kind: 'coding-agent', deviceId: 'mac-1', platform: 'macos', retention: 'snapshot' });
  sources.register({ id: 'src-gcal', name: 'GCal', kind: 'google-calendar', deviceId: 'central', platform: 'import', retention: 'snapshot' });
  sources.register({ id: 'src-lark', name: 'Lark', kind: 'lark', deviceId: 'central', platform: 'import', retention: 'snapshot' });
  sources.register({ id: 'src-feishu-rec', name: 'Feishu Rec', kind: 'feishu-recordings', deviceId: 'central', platform: 'import', retention: 'snapshot' });

  // 1. Live capture & note
  const noteId = randomUUID();
  await ingress.capture({
    id: noteId,
    deviceId: 'mac-1',
    deviceName: 'Mac',
    platform: 'macos',
    capturedAt: '2026-10-10T10:00:00.000Z',
    source: 'note',
    appId: 'dev.mote',
    appName: 'Mote',
    windowTitle: 'Quick note',
    durationMs: 0,
    ocrText: 'Remember to buy espresso beans',
  });
  assert.match(reader.getById(noteId)!.contentText, /espresso beans/);

  // 2. Coding incremental conversation folds into one item per session
  const baseCoding = {
    version: 1 as const,
    provider: 'antigravity',
    sessionId: 'sess-1',
    projectKey: createHash('sha256').update('/repo').digest('hex'),
    projectName: 'mote',
    part: 0,
    parts: 1,
  };
  await ingress.sourceItem('src-coding', {
    externalId: 'coding:antigravity:e1:0',
    revision: '1',
    observedAt: '2026-10-10T10:01:00.000Z',
    title: 'Antigravity',
    kind: 'message',
    layer: 'snapshot',
    text: 'Ship the unified ingest adapter',
    document: { contentRole: 'transcript', recordedAt: '2026-10-10T10:01:00.000Z', coding: { ...baseCoding, eventId: 'e1', role: 'user', attribution: 'human', order: { entry: 1, event: 0 } } },
  });
  await ingress.sourceItem('src-coding', {
    externalId: 'coding:antigravity:e2:0',
    revision: '2',
    observedAt: '2026-10-10T10:02:00.000Z',
    title: 'Antigravity',
    kind: 'message',
    layer: 'snapshot',
    text: 'Adapter implemented and tested.',
    document: { contentRole: 'transcript', recordedAt: '2026-10-10T10:02:00.000Z', coding: { ...baseCoding, eventId: 'e2', role: 'assistant', attribution: 'agent', channel: 'final', order: { entry: 2, event: 0 } } },
  });
  const codingItems = reader.query({ modalities: ['conversation'], sourceIds: ['src-coding'] });
  assert.equal(codingItems.length, 1);
  assert.match(codingItems[0]!.contentText, /Ship the unified ingest adapter/);
  assert.match(codingItems[0]!.contentText, /Adapter implemented and tested/);

  // 3. Calendar event with identical iCalUID collapses across Google Calendar and Lark
  await ingress.sourceItem('src-gcal', {
    externalId: 'gcal-1',
    revision: '1',
    observedAt: '2026-10-10T09:00:00.000Z',
    title: 'Architecture Sync',
    kind: 'calendar',
    layer: 'snapshot',
    text: 'Weekly sync',
    calendar: { start: '2026-10-11T09:00:00.000Z', end: '2026-10-11T10:00:00.000Z', allDay: false, status: 'confirmed' },
    providerMeta: { iCalUID: 'uid-sync-42' },
  });
  await ingress.sourceItem('src-lark', {
    externalId: 'lark-1',
    revision: '1',
    observedAt: '2026-10-10T09:01:00.000Z',
    title: 'Architecture Sync',
    kind: 'calendar',
    layer: 'snapshot',
    text: 'Weekly sync',
    calendar: { start: '2026-10-11T09:00:00.000Z', end: '2026-10-11T10:00:00.000Z', allDay: false, status: 'confirmed' },
    providerMeta: { iCalUID: 'uid-sync-42' },
  });
  assert.equal(reader.query({ modalities: ['event'], sourceKinds: ['google-calendar', 'lark'] }).length, 1);

  // 4. Cloud recording with pre-provided transcript stored as blob + transcript output
  const recAck = await ingress.sourceItem('src-feishu-rec', {
    externalId: 'rec-1',
    revision: '1',
    observedAt: '2026-10-10T11:00:00.000Z',
    title: 'Product review.m4a',
    kind: 'file',
    layer: 'snapshot',
    text: 'We approved the Q4 roadmap today.',
  });
  assert.match(reader.getById(recAck.id)!.contentText, /Q4 roadmap/);
});

test('T3-3-02 FactStreamReader & MoteContextPort hydrate derived PDF/transcript text and collapse shadowed duplicates; FileProcessing skips shadowed duplicate ASR', async t => {
  const dir = makeDir(t);
  const store = new Store(dir);
  t.after(() => store.close());
  const sources = new SourceStore(store);
  const files = new FileStore(store, sources);
  const ingress = new IngressService(store, sources, files);

  sources.register({ id: 'src-android', name: 'Phone', kind: 'local-files', deviceId: 'phone-1', platform: 'android', retention: 'archive' });
  sources.register({ id: 'src-zip', name: 'ZIP Upload', kind: 'upload', deviceId: 'web-1', platform: 'import', retention: 'archive' });

  const audioBytes = Buffer.from('identical-call-recording-payload-bytes');
  const uploadFile = async (sourceId: string, name: string) => {
    const manifest: FileRevision = {
      sourceId,
      previousRevision: null,
      item: { externalId: name, revision: '1', observedAt: '2026-10-10T10:00:00.000Z', title: name, kind: 'file', layer: 'original', text: '', mimeType: 'audio/mpeg', deleted: false },
      relativePath: name,
      sizeBytes: audioBytes.length,
      sha256: sha256(audioBytes),
    };
    const begin = files.begin(manifest, () => {});
    files.part(begin.uploadId, 0, audioBytes, () => {});
    return ingress.fileCommit(begin.uploadId, () => {});
  };

  const primaryAck = await uploadFile('src-android', 'Alice(13800138000)_20261010100000.mp3');
  const shadowAck = await uploadFile('src-zip', 'Alice(13800138000)_20261010100000.mp3');

  // FileProcessing skips the shadowed ZIP copy so ASR never runs twice
  let asrCalls = 0;
  const processing = new FileProcessing(
    testScope(t),
    files,
    { transcribe: async () => { asrCalls++; return { durationMs: 1000, segments: [{ startMs: 0, endMs: 1000, text: 'Paid $42.00 for lunch receipt' }] }; } },
    undefined,
    {},
  );
  t.after(() => processing.close());
  await processing.runtime.ready;
  store.db.prepare("UPDATE file_jobs SET auto_eligible=1,state='waiting',available_at=0 WHERE capture_id IN (?,?)").run(primaryAck.id, shadowAck.id);
  processing.prepare();
  const shadowJob = store.db.prepare('SELECT state,error FROM file_jobs WHERE capture_id=?').get(shadowAck.id) as { state: string; error: string };
  assert.equal(shadowJob.state, 'superseded');
  assert.equal(shadowJob.error, 'shadowed_duplicate');

  // Simulate derived transcript/document_text stored in file_artifacts (inline captures.json ocrText remains '')
  store.db.prepare("INSERT INTO file_artifacts(id,capture_id,kind,created_at,config_revision,json,current) VALUES(?,'id','transcript',?,'1',?,1)".replace("'id'", '?'))
    .run(randomUUID(), primaryAck.id, '2026-10-10T10:05:00.000Z', JSON.stringify({ text: 'Paid $42.00 at Starbucks receipt' }));

  const facts = new FactStreamReader(store);
  const rows = facts.query({ sources: ['file'] });
  assert.equal(rows.length, 1, 'shadowed duplicate must be collapsed in FactStreamReader');
  assert.equal(rows[0]!.id, primaryAck.id);
  assert.match(rows[0]!.text, /Starbucks receipt/, 'empty ocrText must be hydrated from derived artifact');

  const day = facts.queryDay({ date: '2026-10-10', timeZone: 'UTC', sources: ['file'] });
  const dayAll = [...day.dated, ...day.undated];
  assert.equal(dayAll.length, 1);
  assert.match(dayAll[0]!.text, /Starbucks receipt/);

  const port = createMoteContextPort({ db: store.db, facts });
  const visible = await port.queryVisibleCaptures({ after: '2026-10-09T00:00:00.000Z', before: '2026-10-11T00:00:00.000Z' });
  const fileVis = visible.filter(v => v.source === 'file');
  assert.equal(fileVis.length, 1);
  assert.match(fileVis[0]!.ocrText, /Starbucks receipt/);
  assert.equal(asrCalls, 0);
});

test('all 6 audio ingest paths unify into blob modality with dedup and pre-provided transcript skip', t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-audio-6paths-'));
  const store = new Store(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const pipeline = new IngestPipeline(store.db);
  const sharedHash = 'a'.repeat(64);
  const baseAt = '2026-10-12T08:00:00.000Z';

  // 1. Android call recording folder sync (local-files, precedence 0)
  const androidSync = pipeline.ingest({
    modality: 'blob',
    sourceId: 'android-call-sync',
    sourceKind: 'local-files',
    externalId: 'calls/20261012_080000_Alice.m4a',
    revision: '1',
    deviceId: 'pixel-9',
    platform: 'android',
    observedAt: baseAt,
    title: '20261012_080000_Alice.m4a',
    text: '',
    mimeType: 'audio/mp4',
    blob: { assetHash: sharedHash, mimeType: 'audio/mp4', fileName: '20261012_080000_Alice.m4a' },
  });
  assert.equal(androidSync.shadowed, false);
  assert.equal(androidSync.needsAsr, true);

  // 2. ZIP upload of exact same audio (upload, precedence 2) -> shadowed, skips ASR
  const zipUpload = pipeline.ingest({
    modality: 'blob',
    sourceId: 'zip-import-1',
    sourceKind: 'upload',
    externalId: 'archive/call.m4a',
    revision: '1',
    deviceId: 'import',
    platform: 'import',
    observedAt: baseAt,
    title: 'call.m4a',
    text: '',
    mimeType: 'audio/mp4',
    blob: { assetHash: sharedHash, mimeType: 'audio/mp4', fileName: 'call.m4a' },
  });
  assert.equal(zipUpload.shadowed, true);
  assert.equal(zipUpload.canonicalItemId, androidSync.id);
  assert.equal(zipUpload.needsAsr, false);

  // 3. Cloud recording (Feishu/DingTalk) with pre-provided transcript -> blob + skips ASR
  const cloudRec = pipeline.ingest({
    modality: 'blob',
    sourceId: 'feishu-recordings',
    sourceKind: 'feishu-recordings',
    externalId: 'rec-900',
    revision: '1',
    deviceId: 'cloud',
    platform: 'import',
    observedAt: baseAt,
    title: 'Weekly sync',
    text: '',
    mimeType: 'audio/mpeg',
    blob: {
      assetHash: 'b'.repeat(64),
      mimeType: 'audio/mpeg',
      fileName: 'weekly.mp3',
      transcript: { text: 'Alice: Ship the unified ingest pipeline.' },
    },
  });
  assert.equal(cloudRec.needsAsr, false);
  assert.equal(cloudRec.shadowed, false);

  // 4. Mac meeting recording, 5. Android recorder uploader, 6. iOS recorder
  for (const [sourceId, platform, hashChar] of [
    ['mac-meeting', 'macos', 'c'],
    ['android-rec', 'android', 'd'],
    ['ios-rec', 'ios', 'e'],
  ] as const) {
    const res = pipeline.ingest({
      modality: 'blob',
      sourceId,
      sourceKind: 'local-recording',
      externalId: `${sourceId}-1.m4a`,
      revision: '1',
      deviceId: `${platform}-dev`,
      platform,
      observedAt: baseAt,
      title: `${sourceId}-1.m4a`,
      text: '',
      mimeType: 'audio/mp4',
      blob: { assetHash: hashChar.repeat(64), mimeType: 'audio/mp4', fileName: `${sourceId}-1.m4a` },
    });
    assert.equal(res.needsAsr, true);
  }

  const reader = new ContextReadService(store.db);
  const all = reader.query({ modalities: ['blob'], limit: 20 });
  assert.equal(all.length, 5, '5 distinct canonical audio blobs (ZIP duplicate collapsed)');
  const cloudItem = all.find(i => i.id === cloudRec.id)!;
  assert.match(cloudItem.contentText, /Ship the unified ingest pipeline/);
});
