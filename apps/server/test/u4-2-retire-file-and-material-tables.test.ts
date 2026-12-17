import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import type { ConfigurationPlatformOptions } from '../src/config.js';
import { EvidenceStore as Store } from '../src/evidence-store.js';
import { materialId } from '../src/materials.js';
import { RETIRED_U4_1_TABLES, RETIRED_U4_2_TABLES } from '../src/unified-storage.js';

const inactive = {
  configured: false,
  query: async () => { throw Error('No fixture model call authorized'); },
  close: async () => {},
};

const config = (dataDir: string): ConfigurationPlatformOptions => ({
  path: join(dataDir, 'mote.yaml'),
  privateCredential: { token: 'generated-u4-2-owner-token', tokenPath: 'generated' },
  initialDocument: {
    version: 1,
    revision: 0,
    storage: { dataDir, maxExportBytes: 20_000_000 },
    server: { profile: 'test', host: '127.0.0.1', port: 0, allowedOrigins: [] },
    execution: { insightIntervalHours: 0 },
    models: {
      deployment: {
        model: '',
        baseUrl: 'https://generated.invalid',
        apiKey: '',
        allowUnauthenticatedLocal: false,
        protocol: 'deepseek',
        reasoningEffort: 'high',
      },
      embedding: { model: '', baseUrl: '', apiKey: '' },
    },
    diagnostics: { level: 'silent' },
  },
});

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

test('U4-2: retires 6 file_* and 8 material_* tables + 3 file_chunk_fts triggers, keeps zero-copy chunks, and cleans up cascades', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-u4-2-'));
  const node = await buildApp(config(dir), { agent: inactive, backgroundWorker: false });
  t.after(async () => {
    await node.app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const db = node.store.db;

  // 1. All 14 U4-2 + 8 U4-1 retired tables are absent on a fresh vault.
  for (const retired of [...RETIRED_U4_1_TABLES, ...RETIRED_U4_2_TABLES]) {
    assert.equal(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(retired),
      undefined,
      `retired table ${retired} must not exist`,
    );
  }
  const triggers = (
    db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' ORDER BY name").all() as { name: string }[]
  ).map(r => r.name);
  assert.deepEqual(triggers, [
    'captures_fts_delete',
    'captures_fts_insert',
    'captures_fts_update',
    'memories_fts_unified_delete',
    'memories_fts_unified_insert',
    'memories_fts_unified_update',
  ]);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

  // 2. Provider transcript revision writes into file_control_state, item_outputs, item_chunks, pipeline_work_queue, and items_fts (without triggers).
  const now = '2026-12-18T02:00:00.000Z';
  node.sources.register({ id: 'src-u42', name: 'U4-2 Source', kind: 'upload', deviceId: 'dev-u42', platform: 'import', retention: 'archive' });
  const uniqueChunkText = 'Generated zero-copy transcript alpha-zeta-90421';
  const saved = await node.files.transcriptRevision(
    'src-u42',
    { externalId: 'rec-u42', kind: 'file', title: 'Recording U4-2', observedAt: now, deleted: false },
    uniqueChunkText,
    { coverage: 'full', durationMs: 2500, engine: 'fixture', segments: [{ startMs: 0, endMs: 2500, text: uniqueChunkText }] },
    () => {},
  );
  assert.equal(saved.duplicate, false);
  const captureId = saved.id;

  const chunkRow = db.prepare('SELECT id, item_id, text FROM item_chunks WHERE item_id=?').get(captureId) as { id: string; item_id: string; text: string } | undefined;
  assert.ok(chunkRow);
  assert.equal(chunkRow.text, uniqueChunkText);
  assert.ok(db.prepare("SELECT 1 FROM file_control_state WHERE id=? AND kind='file_version'").get(`fv:${captureId}`));
  assert.ok(db.prepare("SELECT 1 FROM file_control_state WHERE item_id=? AND kind='file_head'").get(captureId));
  assert.ok(db.prepare("SELECT 1 FROM item_outputs WHERE item_id=? AND kind='file_artifact' AND revision='transcript' AND current=1").get(captureId));
  assert.equal(
    (db.prepare("SELECT revision FROM pipeline_work_queue WHERE id=? AND kind='file_job'").get(`fj:${captureId}`) as { revision: string }).revision,
    'succeeded',
  );
  // Lexical search via FileStore finds the chunk through items_fts.
  const searchHits = node.files.search({ query: 'alpha-zeta-90421' });
  assert.equal(searchHits.length, 1);
  assert.equal(searchHits[0]!.id, chunkRow.id);

  // 3. Real MaterialOrganizer AND explicit MaterialStore.publish resolve chunk text zero-copy against item_chunks.
  await node.materialOrganizer.tick(200);
  const organizedId = materialId('src-u42', 'rec-u42');
  const payloadHash = sha(uniqueChunkText);
  assert.equal(
    db.prepare("SELECT 1 FROM material_state WHERE id=? AND kind='material_payload'").get(`mp:${payloadHash}`),
    undefined,
    'real organizer chunk block must not duplicate payload text into material_state',
  );
  const organizedRead = node.materials.read(organizedId);
  assert.ok(organizedRead.text.includes(uniqueChunkText));

  const matId = materialId('src-u42', 'rec-u42-explicit');
  const mat = node.materials.publish({
    id: matId,
    kind: 'mote.file',
    schemaVersion: 1,
    title: 'Recording U4-2',
    origin: { sourceId: 'src-u42', externalId: 'rec-u42-explicit', firstAt: now, lastAt: now },
    blocks: [{
      id: `chunk:${chunkRow.id}`,
      kind: 'text',
      format: 'transcript',
      text: uniqueChunkText,
      memberIds: [captureId],
      locator: { chunkId: chunkRow.id, startMs: 0, endMs: 2500 },
      evidenceIds: [chunkRow.id],
    }],
    members: [{ id: captureId, kind: 'capture', ref: `capture:${captureId}` }],
    coverage: { state: 'complete' },
    fidelity: { state: 'derived' },
    retention: { original: 'retained', policy: 'keep' },
  });
  assert.equal(
    db.prepare("SELECT 1 FROM material_state WHERE id=? AND kind='material_payload'").get(`mp:${payloadHash}`),
    undefined,
    'zero-copy chunk block must not duplicate payload text into material_state',
  );
  const blockMeta = JSON.parse(String((db.prepare("SELECT metadata_json FROM material_state WHERE kind='material_block' AND item_id=?").get(mat.id) as { metadata_json: string }).metadata_json)) as { source_chunk_id: string | null };
  assert.equal(blockMeta.source_chunk_id, chunkRow.id);

  // Reading the material page and HTTP /api/materials route returns exact text.
  const page = node.materials.read(mat.ref);
  assert.equal(page.text.trim(), uniqueChunkText);
  const httpRes = await node.app.inject({
    method: 'GET',
    url: `/api/materials/${encodeURIComponent(mat.id)}`,
    headers: { authorization: 'Bearer generated-u4-2-owner-token' },
  });
  assert.equal(httpRes.statusCode, 200);
  const httpBody = httpRes.json() as { id: string; textLength: number };
  assert.equal(httpBody.id, mat.id);
  assert.equal(httpBody.textLength, uniqueChunkText.length + 1);

  // 4. Attach a memory_input_plans row and a standalone material (to test cascade cleanup + FK-free cleanup).
  const mjId = randomUUID();
  const planId = randomUUID();
  db.prepare('INSERT INTO memory_jobs VALUES(?,?,?)').run(mjId, now, JSON.stringify({ id: mjId, status: 'pending' }));
  db.prepare('INSERT INTO memory_input_plans(id,job_id,material_id,json) VALUES(?,?,?,?)').run(planId, mjId, mat.id, '{}');

  // Also test copy-on-delete: a second material citing a second chunk whose capture is deleted separately.
  const otherCap = await node.sources.upsert('src-u42', {
    externalId: 'note-u42',
    revision: 'r1',
    observedAt: now,
    kind: 'message',
    layer: 'original',
    text: 'Standalone holder',
  });
  const survivingMatId = materialId('src-u42', 'note-u42-surviving');
  node.materials.publish({
    id: survivingMatId,
    kind: 'mote.note',
    schemaVersion: 1,
    title: 'Surviving Zero-Copy Ref',
    origin: { sourceId: 'src-u42', externalId: 'note-u42-surviving', firstAt: now, lastAt: now },
    blocks: [{
      id: 'b0',
      kind: 'text',
      format: 'plain',
      text: uniqueChunkText,
      memberIds: [otherCap.id],
      locator: { chunkId: chunkRow.id },
    }],
    members: [{ id: otherCap.id, kind: 'capture', ref: `capture:${otherCap.id}` }],
    coverage: { state: 'complete' },
    fidelity: { state: 'lossless' },
    retention: { original: 'retained', policy: 'keep' },
  });

  // 5. Deleting the file cascades item_chunks, item_outputs, file_control_state, file_job, cascaded material, memory_input_plans, and FTS; surviving material preserves its text via copy-on-delete.
  node.files.forget(captureId);
  assert.equal(db.prepare('SELECT count(*) n FROM item_chunks WHERE item_id=?').get(captureId)!.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM item_outputs WHERE item_id=? AND kind='file_artifact'").get(captureId)!.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM file_control_state WHERE item_id=? AND kind IN ('file_version','file_head')").get(captureId)!.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM pipeline_work_queue WHERE id=?").get(`fj:${captureId}`)!.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM material_state WHERE item_id=?").get(mat.id)!.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM material_state WHERE item_id=?").get(organizedId)!.n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM memory_input_plans WHERE material_id=?').get(mat.id)!.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM items_fts_keys WHERE kind='file_chunk' AND item_id=?").get(chunkRow.id)!.n, 0);
  assert.equal(node.files.search({ query: 'alpha-zeta-90421' }).length, 0);

  // Surviving material still reads the preserved copy-on-delete text!
  assert.equal(node.materials.read(survivingMatId).text.trim(), uniqueChunkText);
  assert.ok(db.prepare("SELECT 1 FROM material_state WHERE id=? AND kind='material_payload'").get(`mp:${payloadHash}`));

  // Forgetting the surviving material GCs the materialized payload.
  assert.equal(node.materials.forget(survivingMatId), true);
  assert.equal(db.prepare("SELECT 1 FROM material_state WHERE id=? AND kind='material_payload'").get(`mp:${payloadHash}`), undefined);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

  // 6. Reopening drops resurrected legacy file_* and material_* tables + triggers.
  db.exec('CREATE TABLE file_versions(capture_id TEXT PRIMARY KEY); CREATE TABLE material_heads(id TEXT PRIMARY KEY);');
  const reopened = new Store(dir);
  try {
    assert.equal(reopened.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='file_versions'").get(), undefined);
    assert.equal(reopened.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='material_heads'").get(), undefined);
  } finally {
    reopened.close();
  }
});
