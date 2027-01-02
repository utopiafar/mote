import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { EvidenceStore as Store, sha256 } from '../src/evidence-store.js';
import { findCanonicalDuplicateCapture } from '../src/cross-source-dedup.js';
import { MaterialStore } from '../src/materials.js';
import { SourcePipelineRuntime } from '../src/source-pipelines.js';
import { SourceStore } from '../src/sources.js';
import { FileStore, type FileRevision } from '../src/files.js';
import { IngressService } from '../src/ingress.js';
import { IngestPipeline } from '../src/ingest-pipeline.js';
import { FileProcessing } from '../src/file-processing.js';
import { FactStreamReader } from '../src/fact-stream.js';
import { ContextReadService } from '../src/context-read-service.js';
import { createMoteContextPort } from '../src/plugins/plugin-context-service.js';
import { testScope } from './fixtures/plugin-scope.js';
import { followupFixture } from './fixtures/proactive-followup.js';

function makeDir(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'mote-ingest-conv-'));
  return dir;
}

test('T3-3-01 IngressService converges capture, note, sourceItem (coding + calendar + cloud recording), and file commits into v2 items', async t => {
  const dir = makeDir(t);
  const store = await openTestStore(dir);
  const runtime = new SourcePipelineRuntime(store, new MaterialStore(store), [], testScope(t));
  t.after(async () => { await runtime.close(); await store.close(); rmSync(dir, { recursive: true, force: true }); });
  await runtime.ready;
  const sources = new SourceStore(store, runtime);
  const files = new FileStore(store, sources);
  const ingress = new IngressService(store, sources, files);
  const reader = new ContextReadService(store.db);

  for (const kind of ['google-calendar', 'lark', 'feishu-recordings']) {
    try { sources.capabilities.register(kind, { lifecycle: 'continuous', discovery: 'explicit-selection', listening: 'polling', readOriginal: 'none', synchronization: 'push-only', externalWrite: false }); } catch { /* already registered */ }
  }
  await sources.register({ id: 'src-coding', name: 'Coding', kind: 'coding-agent', deviceId: 'mac-1', platform: 'macos', retention: 'snapshot' });
  await sources.register({ id: 'src-gcal', name: 'GCal', kind: 'google-calendar', deviceId: 'central', platform: 'import', retention: 'snapshot' });
  await sources.register({ id: 'src-lark', name: 'Lark', kind: 'lark', deviceId: 'central', platform: 'import', retention: 'snapshot' });
  await sources.register({ id: 'src-feishu-rec', name: 'Feishu Rec', kind: 'feishu-recordings', deviceId: 'central', platform: 'import', retention: 'snapshot' });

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
  assert.match((await reader.getById(noteId))!.contentText, /espresso beans/);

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
  const codingItems = await reader.query({ modalities: ['conversation'], sourceIds: ['src-coding'] });
  assert.equal(codingItems.length, 1);
  assert.match(codingItems[0]!.contentText, /Ship the unified ingest adapter/);
  assert.match(codingItems[0]!.contentText, /Adapter implemented and tested/);

  // 3. Calendar event with identical iCalUID collapses across Google Calendar and Lark
  const firstCalendar = await ingress.sourceItem('src-gcal', {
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
  const secondCalendar = await ingress.sourceItem('src-lark', {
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
  const calendarQuery = { modalities: ['event'], sourceKinds: ['google-calendar', 'lark'] } as const;
  assert.deepEqual((await reader.query(calendarQuery)).map(item => item.id), [firstCalendar.id]);
  const copies = await reader.query({ ...calendarQuery, includeShadowed: true });
  assert.equal(copies.length, 2);
  assert.equal(copies.find(item => item.id === secondCalendar.id)?.canonicalItemId, firstCalendar.id);
  // A tombstone must free the live peer, never a previous source revision.
  await ingress.sourceItem('src-gcal', {
    externalId: 'gcal-1', revision: '2', observedAt: '2026-10-10T09:02:00.000Z',
    kind: 'calendar', layer: 'snapshot', text: '', deleted: true,
    calendar: { start: '2026-10-11T09:00:00.000Z', end: '2026-10-11T10:00:00.000Z', allDay: false, status: 'cancelled' },
  });
  assert.deepEqual((await reader.query(calendarQuery)).map(item => item.id), [secondCalendar.id]);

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
  assert.match((await reader.getById(recAck.id))!.contentText, /Q4 roadmap/);
});

test('T3-3-02 FactStreamReader & MoteContextPort hydrate derived PDF/transcript text and collapse shadowed duplicates; FileProcessing skips shadowed duplicate ASR', async t => {
  const dir = makeDir(t);
  const store = await openTestStore(dir);
  let processing: FileProcessing | undefined;
  t.after(async () => { await processing?.close(); await store.close(); rmSync(dir, { recursive: true, force: true }); });
  const sources = new SourceStore(store);
  const files = new FileStore(store, sources);
  const ingress = new IngressService(store, sources, files);

  await sources.register({ id: 'src-android', name: 'Phone', kind: 'local-files', deviceId: 'phone-1', platform: 'android', retention: 'archive' });
  await sources.register({ id: 'src-zip', name: 'ZIP Upload', kind: 'upload', deviceId: 'web-1', platform: 'import', retention: 'archive' });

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
    const begin = await files.begin(manifest, () => {});
    await files.part(begin.uploadId, 0, audioBytes, () => {});
    return ingress.fileCommit(begin.uploadId, () => {});
  };

  const primaryAck = await uploadFile('src-android', 'Alice(13800138000)_20261010100000.mp3');
  const shadowAck = await uploadFile('src-zip', 'Alice(13800138000)_20261010100000.mp3');

  // FileProcessing skips the shadowed ZIP copy so ASR never runs twice
  let asrCalls = 0;
  processing = new FileProcessing(
    testScope(t),
    files,
    { transcribe: async () => { asrCalls++; return { durationMs: 1000, segments: [{ startMs: 0, endMs: 1000, text: 'Paid $42.00 for lunch receipt' }] }; } },
    undefined,
    {},
  );
  await processing.runtime.ready;
  await store.db.run("UPDATE pipeline_work_queue SET revision='waiting',metadata_json=metadata_json||jsonb_build_object('auto_eligible',1,'available_at',0) WHERE kind='file_job' AND item_id IN ($1,$2)", [primaryAck.id, shadowAck.id]);
  await processing.prepare();
  const shadowJob = await store.db.get("SELECT revision AS state,metadata_json->>'error' AS error FROM pipeline_work_queue WHERE kind='file_job' AND item_id=$1", [shadowAck.id]) as { state: string; error: string };
  assert.equal(shadowJob.state, 'superseded');
  assert.equal(shadowJob.error, 'shadowed_duplicate');

  // Hydrate from the current transcript output with no inline OCR body.
  await store.db.run(`INSERT INTO item_outputs(id,item_id,kind,revision,created_at,content_text,metadata_json,current)
    VALUES($1,$2,'file_artifact','transcript',$3,'1',$4,true)`, [randomUUID(), primaryAck.id, '2026-10-10T10:05:00.000Z', { text: 'Paid $42.00 at Starbucks receipt' }]);

  const facts = new FactStreamReader(store);
  const rows = await facts.query({ sources: ['file'] });
  assert.equal(rows.length, 1, 'shadowed duplicate must be collapsed in FactStreamReader');
  assert.equal(rows[0]!.id, primaryAck.id);
  assert.match(rows[0]!.text, /Starbucks receipt/, 'empty ocrText must be hydrated from derived artifact');

  const day = await facts.queryDay({ date: '2026-10-10', timeZone: 'UTC', sources: ['file'] });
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

test('all 6 audio ingest paths unify into blob modality with dedup and pre-provided transcript skip', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-audio-6paths-'));
  const store = await openTestStore(dir);
  t.after(async () => {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const pipeline = new IngestPipeline(store.db);
  const sharedHash = 'a'.repeat(64);
  const baseAt = '2026-10-12T08:00:00.000Z';

  // 1. Android call recording folder sync (local-files, precedence 0)
  const androidSync = await pipeline.ingest({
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
  const zipUpload = await pipeline.ingest({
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
  const cloudRec = await pipeline.ingest({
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
    const res = await pipeline.ingest({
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
  const all = await reader.query({ modalities: ['blob'], limit: 20 });
  assert.equal(all.length, 5, '5 distinct canonical audio blobs (ZIP duplicate collapsed)');
  const cloudItem = all.find(i => i.id === cloudRec.id)!;
  assert.match(cloudItem.contentText, /Ship the unified ingest pipeline/);
});

async function textImports(t: test.TestContext) {
  const f = await followupFixture(t, () => ({}));
  const text = 'Generated workshop notes for Friday.';
  const file = (name: string, body = text) => ({ name, dataBase64: Buffer.from(body).toString('base64') });
  const upload = async (...files: ReturnType<typeof file>[]) => {
    const response = await f.request('POST', '/api/imports', { processing: 'automatic', files });
    assert.equal(response.statusCode, 202, response.body);
    const { id } = response.json();
    await f.node.importServices.importTasks.get(id);
    const job = await f.node.imports.get(id);
    assert.equal(job.status, 'completed', job.error);
    return job;
  };
  return { f, file, upload, text };
}

test('parity3 automatic review skips a renamed .txt copy but keeps different bytes with the same decoded text', async t => {
  const { f, file, upload, text } = await textImports(t);
  const first = await upload(file('a.txt'));
  await f.review(...first.captureIds);
  const second = await upload(file('b.txt'), file('bom.txt', '\uFEFF' + text));
  assert.notEqual(second.sourceId, first.sourceId);
  assert.deepEqual((await f.node.store.evidence(second.captureIds)).map(r => r.ocrText), [text, text]);
  await f.review(...second.captureIds);

  const seen = f.contexts.flatMap(c => c.materials as { title: string; changed: boolean }[]);
  assert.deepEqual(seen.filter(m => m.changed).map(m => m.title), ['a.txt', 'bom.txt']);
  assert.ok(!seen.some(m => m.title === 'b.txt'), 'the copy must also stay out of catalog context');
});

test('parity4 | an excluded first upload leaves one authorized copy for review and catalog context', async t => {
  const { f, file, upload } = await textImports(t);
  const first = await upload(file('a.txt'));
  await f.review(...first.captureIds);
  await f.authorize('exclude', [first.sourceId]);
  const second = await upload(file('b.txt'));
  await f.review(...second.captureIds);
  const third = await upload(file('c.txt'));
  assert.equal(new Set([first.sourceId, second.sourceId, third.sourceId]).size, 3);
  assert.equal(third.captureIds.length, 1);
  // A distinct change still opens a review, so a skipped copy can leak back into the catalog.
  const note = await f.note('Generated independent workshop update.');
  await f.review(...third.captureIds, note.id);
  const files = f.contexts.slice(1).flatMap(c => c.materials as { title: string; changed: boolean }[])
    .filter(m => m.title.endsWith('.txt'));
  assert.deepEqual(files.filter(m => m.changed).map(m => m.title), ['b.txt']);
  assert.ok(files.every(m => m.title === 'b.txt'), 'neither the excluded original nor the third copy belongs in context');
});

test('parity3 a legacy duplicate transcript paused at startup recovers extraction on resume without restarting', async t => {
  const dir = makeDir(t);
  const store = await openTestStore(dir);
  const sources = new SourceStore(store), files = new FileStore(store, sources);
  let processing: FileProcessing | undefined;
  t.after(async () => { await processing?.close(); await files.close(); await store.close(); rmSync(dir, { recursive: true, force: true }); });
  sources.capabilities.register('generated.recordings', { lifecycle: 'continuous', discovery: 'provider-list', listening: 'polling', readOriginal: 'explicit-provider-read', synchronization: 'revisions', externalWrite: false });
  await sources.register({ id: 'provider', name: 'Generated recordings', kind: 'generated.recordings', deviceId: 'provider', platform: 'import', retention: 'archive' });
  await sources.register({ id: 'folder', name: 'Generated folder', kind: 'local-files', deviceId: 'mac', platform: 'macos', retention: 'archive' });
  const text = 'Generated recording transcript.', allow = () => {};
  const { id } = await files.transcriptRevision('provider', {
    externalId: 'call', kind: 'file', title: 'Call', observedAt: '2026-10-10T10:00:00Z', deleted: false, document: { contentRole: 'transcript' },
  }, text, { durationMs: 1000, coverage: 'full', segments: [{ startMs: 0, endMs: 1000, text }] }, allow);
  const bytes = await buffer(files.bytes(id));
  const { uploadId } = await files.begin({ sourceId: 'folder', previousRevision: null, relativePath: 'call.json',
    item: { externalId: 'call.json', title: 'call.json', revision: '1', observedAt: '2026-10-09T10:00:00Z', kind: 'file', layer: 'original', text: '', mimeType: 'application/json' },
    sizeBytes: bytes.length, sha256: sha256(bytes) }, allow);
  await files.part(uploadId, 0, bytes, allow);
  const canonical = await files.commit(uploadId, allow);
  assert.equal((await findCanonicalDuplicateCapture(store, id))?.canonicalCaptureId, canonical.id);

  // The old summary poll superseded both stages despite the intact provider artifact.
  const legacy = await store.db.run(`UPDATE pipeline_work_queue SET revision='superseded', content_text='superseded',
    metadata_json=metadata_json||'{"error":"shadowed_duplicate"}'
    WHERE kind='file_job' AND item_id=$1 AND current AND revision='succeeded' AND content_text='waiting'`, [id]);
  assert.equal(legacy.changes, 1);
  await sources.update('provider', { enabled: false });
  processing = new FileProcessing(testScope(t), files);
  await processing.initializeConfiguration();
  await processing.prepare();
  assert.equal(await files.readableFile(id), undefined);

  await sources.update('provider', { enabled: true });
  await sources.update('folder', { enabled: false });
  assert.equal(await files.readableFile(id), id);
  assert.equal(await findCanonicalDuplicateCapture(store, id), undefined);
  await processing.prepare();
  const { job } = await files.detail(id);
  assert.equal(job?.state, 'succeeded');
  assert.equal(job?.summary_state, 'superseded');
});
