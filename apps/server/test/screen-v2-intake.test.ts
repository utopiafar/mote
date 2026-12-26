import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { testScope } from './fixtures/plugin-scope.js';
import { defaultCapturePolicy } from '@mote/shared';
import { EvidenceStore as Store, sha256 } from '../src/evidence-store.js';
import { SourceStore } from '../src/sources.js';
import { FileStore } from '../src/files.js';
import { ArchivedFileStore } from '../src/archived-files.js';
import { FileProcessing } from '../src/file-processing.js';
import { ImageProcessing } from '../src/image-processing.js';
import { ExecutionEngine } from '../src/execution-engine.js';
import { MaterialStore, materialId } from '../src/materials.js';
import { MaterialMemoryWork } from '../src/material-memory-work.js';
import { MemoryStrategies } from '../src/memory-strategies.js';
import { MemoryRecipeSettings } from '../src/memory-recipe-settings.js';
import { MaterialOrganizerRuntime } from '../src/material-organizers.js';
import { installCaptureMemoryIntake } from '../src/capture-memory-intake.js';
import { imageMaterialProjection } from '../src/image-materials.js';
import { screenImageSource } from '../src/image-inputs.js';

test('Mac v2 screen captures publish host-bound client OCR products (ready without image_product_missing), organize AX-only screens into daily-events, and keep long source titles valid', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-screen-v2-'));
  const store = await openTestStore(directory);
  const materials = new MaterialStore(store);
  const strategies = new MemoryStrategies();
  const recipeSettings = new MemoryRecipeSettings(store, strategies);
  const memoryWork = new MaterialMemoryWork(store, materials, () => Date.now(), () => true, recipeSettings);
  const sources = new SourceStore(store, undefined, memoryWork.inputs);
  const files = new FileStore(store, sources);
  new ArchivedFileStore(store);
  const engine = new ExecutionEngine(store);
  const processing = new FileProcessing(testScope(t), files, undefined, undefined, { executor: engine });
  await processing.runtime.ready;

  let serverOcrCalls = 0;
  let visualCalls = 0;
  let visualOcrTextSeen = '';
  processing.runtime.registry.get('image.http').process = async () => {
    serverOcrCalls++;
    return { durationMs: 0, segments: [{ startMs: 0, endMs: 0, text: 'Server OCR should not run' }] };
  };
  const disposeIntake = installCaptureMemoryIntake(store, memoryWork);
  const images = new ImageProcessing(store, processing, engine, {
    materials,
    capturePolicy: { ...defaultCapturePolicy(), defaultScreenProcessing: 'ocr_and_vlm' },
    understanding: {
      selection: () => ({ fingerprint: 'fixture-vlm-1', configured: true, receipt: { model: 'fixture-vlm' } }),
      run: async input => {
        visualCalls++;
        visualOcrTextSeen = input.ocr?.segments.map(s => s.text).join('\n') ?? '';
        return { text: 'Visual summary incorporating client AX/Vision text.', regions: [] };
      },
    },
  });
  const organizer = new MaterialOrganizerRuntime(store, materials, [], engine, memoryWork);
  const organize = async () => {
    for (let i = 0; i < 20; i++) if (await organizer.tick(200) === 0) return;
    throw new Error('Organizer did not settle');
  };

  t.after(async () => {
    disposeIntake();
    await engine.close();
    await images.close();
    await organizer.close();
    await processing.close();
    await files.close();
    await store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  await recipeSettings.initialize();
  await images.initialize();
  await organizer.initialize();
  const bytes = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#336699' } }).jpeg().toBuffer();
  const idWithImage = randomUUID();
  await store.ingest({
    id: idWithImage,
    deviceId: 'mac-v2-device',
    deviceName: 'MacBook Pro',
    platform: 'macos',
    source: 'screen',
    capturedAt: '2026-10-01T10:00:00Z',
    durationMs: 0,
    appId: 'com.microsoft.VSCode',
    appName: 'VS Code',
    windowTitle: 'collector.ts — mote',
    ocrText: 'Client AX extracted architecture notes',
    ocr: { status: 'completed', updatedAt: '2026-10-01T10:00:00Z' },
    privacy: { excluded: false, redacted: false, mode: 'local', collection: 'content' },
    imageMime: 'image/jpeg',
    imageBase64: bytes.toString('base64'),
    metadata: {
      version: 1,
      observedAt: '2026-10-01T10:00:00Z',
      capture: {
        displayId: '1',
        trigger: 'window_changed',
        textSource: 'ax',
        ocrEnabled: true,
        maskCount: 0,
      },
    },
  });

  // Also test successful EMPTY client OCR (e.g. blank desktop/photo with zero words) -> must still publish ready product!
  const bytes2 = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#669933' } }).jpeg().toBuffer();
  const idEmptyOcr = randomUUID();
  await store.ingest({
    id: idEmptyOcr,
    deviceId: 'mac-v2-device',
    deviceName: 'MacBook Pro',
    platform: 'macos',
    source: 'screen',
    capturedAt: '2026-10-01T10:00:30Z',
    durationMs: 0,
    appId: 'com.apple.Preview',
    appName: 'Preview',
    windowTitle: 'photo.jpg',
    ocrText: '',
    ocr: { status: 'completed', updatedAt: '2026-10-01T10:00:30Z' },
    privacy: { excluded: false, redacted: false, mode: 'local', collection: 'content' },
    imageMime: 'image/jpeg',
    imageBase64: bytes2.toString('base64'),
  });

  // Also test >8,000-char client OCR (e.g. 12,500 chars) -> must split into schema-valid <=8,000-char segments!
  const bytes3 = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#993366' } }).jpeg().toBuffer();
  const idLongOcr = randomUUID();
  const longClientText = Array.from({ length: 250 }, (_, i) => `Line ${i}: ${'x'.repeat(45)}`).join('\n');
  assert.ok(longClientText.length > 10_000);
  await store.ingest({
    id: idLongOcr,
    deviceId: 'mac-v2-device',
    deviceName: 'MacBook Pro',
    platform: 'macos',
    source: 'screen',
    capturedAt: '2026-10-01T10:00:45Z',
    durationMs: 0,
    appId: 'com.microsoft.VSCode',
    appName: 'VS Code',
    windowTitle: 'big-file.ts',
    ocrText: longClientText,
    ocr: { status: 'completed', updatedAt: '2026-10-01T10:00:45Z' },
    privacy: { excluded: false, redacted: false, mode: 'local', collection: 'content' },
    imageMime: 'image/jpeg',
    imageBase64: bytes3.toString('base64'),
  });

  await images.tick();
  await organize();

  // Server OCR was skipped for ALL THREE captures; VLM understanding ran for ALL THREE!
  assert.equal(serverOcrCalls, 0);
  assert.equal(visualCalls, 3);

  // Image projection has real host-bound OCR products -> state='ready', zero 'image_product_missing' or 'invalid_image_product'!
  const proj1 = (await imageMaterialProjection(store, idWithImage))!;
  assert.ok(proj1.products.some(p => p.kind === 'ocr' && p.text === 'Client AX extracted architecture notes'));
  assert.ok(proj1.jobs.every(j => j.state === 'ready' && !j.reason));

  const proj2 = (await imageMaterialProjection(store, idEmptyOcr))!;
  assert.ok(proj2.products.some(p => p.kind === 'ocr' && p.text === ''));
  assert.ok(proj2.jobs.every(j => j.state === 'ready' && !j.reason));

  const proj3 = (await imageMaterialProjection(store, idLongOcr))!;
  const longProd = proj3.products.find(p => p.kind === 'ocr');
  assert.ok(longProd && longProd.text === longClientText);
  assert.ok((longProd.transcript?.segments.length ?? 0) >= 2);
  assert.ok(longProd.transcript!.segments.every(s => s.text.length <= 8000));
  assert.ok(proj3.jobs.every(j => j.state === 'ready' && !j.reason));

  // Verify capture-event Materials (including >10k client OCR) reach daily-events state='ready'!
  const expectedSourceId = screenImageSource('mac-v2-device', sha256);
  const captureEventMat1 = await materials.get(materialId(expectedSourceId, JSON.stringify(['daily-event', idWithImage])));
  assert.ok(captureEventMat1);
  assert.equal(captureEventMat1.artifacts?.find(a => a.key === 'daily-events')?.state, 'ready');
  const captureEventMat3 = await materials.get(materialId(expectedSourceId, JSON.stringify(['daily-event', idLongOcr])));
  assert.ok(captureEventMat3);
  assert.equal(captureEventMat3.artifacts?.find(a => a.key === 'daily-events')?.state, 'ready');

  // Verify explicit empty recomputation does NOT resurrect superseded client text!
  processing.runtime.registry.get('image.http').process = async () => {
    serverOcrCalls++;
    return { durationMs: 0, segments: [] };
  };
  await images.retry(idWithImage, true);
  await images.tick();
  await organize();
  assert.equal(serverOcrCalls, 1);
  assert.equal((await store.evidence([idWithImage]))[0]?.ocrText, '');

  const [evidence] = await store.evidence([idLongOcr]);
  assert.equal(evidence?.ocrText, longClientText);
  assert.equal(evidence?.windowTitle, 'big-file.ts');
  assert.ok(typeof visualOcrTextSeen === 'string');

  // Image-less AX-only screen capture enters BOTH intake AND mote.capture-event organizer with daily-events ready!
  const idTextOnly = randomUUID();
  await store.ingest({
    id: idTextOnly,
    deviceId: 'mac-v2-device',
    deviceName: 'MacBook Pro',
    platform: 'macos',
    source: 'screen',
    capturedAt: '2026-10-01T10:01:00Z',
    durationMs: 0,
    appId: 'com.apple.Notes',
    appName: 'Notes',
    windowTitle: 'Thermal Degraded Note',
    ocrText: 'Image-less AX-only note text captured during thermal stress',
    ocr: { status: 'completed', updatedAt: '2026-10-01T10:01:00Z' },
    privacy: { excluded: false, redacted: false, mode: 'local', collection: 'content' },
    metadata: {
      version: 1,
      observedAt: '2026-10-01T10:01:00Z',
      captureObservation: {
        id: randomUUID(),
        selected: { duration: true, screenshots: false, structured: true },
      },
      capture: {
        displayId: '1',
        trigger: 'window_changed',
        textSource: 'ax',
        ocrEnabled: false,
        maskCount: 0,
      },
    },
  });

  await organize();
  const intakeRow = await store.db.get('SELECT source_id, input_key, capture_id FROM memory_input_authorizations WHERE capture_id=$1', [idTextOnly]) as { source_id: string; input_key: string; capture_id: string } | undefined;
  assert.equal(intakeRow?.source_id, expectedSourceId);
  assert.equal(intakeRow?.capture_id, idTextOnly);

  const textOnlyMaterial = await materials.get(materialId(expectedSourceId, JSON.stringify(['daily-event', idTextOnly])));
  assert.ok(textOnlyMaterial, 'AX-only screen observation must produce a mote.capture-event Material');
  assert.equal(textOnlyMaterial.artifacts?.find(a => a.key === 'daily-events')?.state, 'ready');

  const memoryReq = await store.db.get("SELECT item_id AS material_id,content_text AS input_key FROM pipeline_work_queue WHERE kind='material_memory_request' AND item_id=$1", [textOnlyMaterial.id]) as { material_id: string; input_key: string } | undefined;
  assert.equal(memoryReq?.input_key, idTextOnly);

  // Verify upstream SourceItem titles > 1000 characters still ingest without global windowTitle rejection!
  await sources.register({ id: 'long-title-src', name: 'Long Title Source', kind: 'custom', deviceId: 'mac-v2-device', platform: 'macos', retention: 'archive' });
  const longTitle = 'A'.repeat(1500);
  const upserted = await sources.upsert('long-title-src', {
    externalId: 'long-doc-1',
    revision: '1',
    observedAt: '2026-10-01T10:02:00Z',
    kind: 'message',
    layer: 'original',
    title: longTitle,
    text: 'Body of a document with a very long title.',
  });
  assert.equal((await store.evidence([upserted.id]))[0]?.windowTitle, longTitle);
});
