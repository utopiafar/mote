import {fixtureMemoryResult} from './fixtures/memory-result.js';
import {assertNativeSearchIndexes,checkOldEpochRefusal} from './helpers/pg-catalog.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { buildApp } from '../src/app.js';
import type { ConfigurationPlatformOptions } from '../src/config.js';
import { EvidenceStore as Store, sha256 } from '../src/evidence-store.js';
import { materialId } from '../src/materials.js';
import {
  RETIRED_DEPENDENCY_TABLES,
  RETIRED_U4_1_TABLES,
  RETIRED_U4_2_TABLES,
  RETIRED_U4_3_TABLES,
} from './fixtures/retired-tables.js';
import { authorizeFixtureModels } from './fixtures/model-authorization.js';

const TOKEN = 'generated-u4-3-owner-token';
const headers = { authorization: `Bearer ${TOKEN}` };

const config = (dataDir: string): ConfigurationPlatformOptions => ({
  path: join(dataDir, 'mote.yaml'),
  privateCredential: { token: TOKEN, tokenPath: 'generated' },
  initialDocument: {
    version: 1,
    revision: 0,
    storage: { dataDir, maxExportBytes: 20_000_000 },
    server: { profile: 'test', host: '127.0.0.1', port: 0, allowedOrigins: [] },
    execution: { insightIntervalHours: 0 },
    models: {
      deployment: {
        model: 'fixture-model',
        provider: 'custom',
        protocol: 'openai-completions',
        baseUrl: 'https://generated.invalid/v1',
        apiKey: 'generated-key',
        allowUnauthenticatedLocal: false,
        reasoningEffort: 'high',
      },
      embedding: { model: '', baseUrl: '', apiKey: '' },
    },
    diagnostics: { level: 'silent' },
  },
});

const RETIRED_DECLARATION_TABLES = [
  'capture_import_declarations',
  'import_owner_declarations',
  'record_context_declarations',
  'source_context_declarations',
  'material_owner_declarations',
] as const;

test('U4-3: single-track Clean v2 schema, architecture gates, and full ingest -> identity -> annotation -> reprocess -> delete/forget loop', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-u4-3-'));
  const node = await buildApp(config(dir), {
    agent: { configured: false, query: async () => { throw Error('No live model call authorized'); }, close: async () => {} },
    backgroundWorker: false,
  });
  t.after(async () => {
    await node.app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const db = node.store.db;

  // 1. Static architecture gates (zero business triggers, ambient isolation, single-track v2).
  const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
  const gateRun = spawnSync(process.execPath, [join(repoRoot, 'scripts/check-dependencies.mjs'), '--architecture', `--root=${repoRoot}`], { encoding: 'utf8' });
  assert.equal(gateRun.status, 0, gateRun.stderr || gateRun.stdout);

  // 2. Require native search indexes, zero retired tables and no user triggers.
  const allTables = (
    await db.all("SELECT tablename AS name FROM pg_tables WHERE schemaname=current_schema() ORDER BY tablename") as { name: string }[]
  ).map(r => r.name);
  const allRetired = [
    ...RETIRED_U4_3_TABLES,
    ...RETIRED_U4_2_TABLES,
    ...RETIRED_U4_1_TABLES,
    ...RETIRED_DEPENDENCY_TABLES,
    ...RETIRED_DECLARATION_TABLES,
    'item_artifacts',
    'ctx_artifact_edges',
  ];
  assert.deepEqual(
    allRetired.filter(name => allTables.includes(name)),
    [],
    'no retired v1 table may exist on a fresh vault',
  );
  await assertNativeSearchIndexes(db);
  assert.deepEqual(await db.all('SELECT conname FROM pg_constraint WHERE connamespace=current_schema()::regnamespace AND contype=\'f\' AND NOT convalidated'), []);
  assert.equal(node.deletion, node.store.deletion, 'host exposes shared DeletionService');

  // 3. Ingest single-track (0 dual-write) via HTTP /api/captures + source item + transcript file.
  const now = '2026-12-18T03:00:00.000Z';
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#226688' } }).png().toBuffer();
  const capId = randomUUID();
  const postCap = await node.app.inject({
    method: 'POST',
    url: '/api/captures',
    headers,
    payload: {
      id: capId,
      deviceId: 'dev-u43',
      deviceName: 'Generated Device',
      platform: 'macos',
      source: 'screen',
      appId: 'com.fixture.notes',
      appName: 'Fixture Notes',
      windowTitle: 'Single Track Note',
      capturedAt: now,
      durationMs: 1000,
      ocrText: 'Generated single-track token omega-u43-7712',
      imageMime: 'image/png',
      imageBase64: png.toString('base64'),
      privacy: { excluded: false, redacted: false, mode: 'none' },
    },
  });
  assert.equal(postCap.statusCode, 201, postCap.body);
  const capRow = await db.get('SELECT id, fingerprint, asset_hash, deleted_at FROM items WHERE id=$1', [capId]) as { id: string; fingerprint: string; asset_hash: string; deleted_at: string | null } | undefined;
  assert.ok(capRow?.fingerprint);
  assert.ok(capRow?.asset_hash);
  assert.equal(capRow?.deleted_at, null);
  assert.equal((await db.get("SELECT count(*) n FROM items WHERE id=$1", [capId]))!.n, 1, 'exactly one row in items (zero dual-write)');
  assert.equal((await node.app.inject({ url: '/api/captures', headers })).json().items.some((r: { id: string }) => r.id === capId), true);
  const imgRes = await node.app.inject({ url: `/api/captures/${capId}/image`, headers });
  assert.equal(imgRes.statusCode, 200);
  assert.deepEqual(imgRes.rawPayload, png);
  assert.equal((await node.store.search({ query: 'omega-u43-7712' })).length, 1);

  // Source item with unresolved SPEAKER_00 -> organized into a Material.
  await authorizeFixtureModels(node);
  await node.sources.register({ id: 'src-rec', name: '录音', kind: 'upload', deviceId: 'dev-u43', platform: 'import', retention: 'archive' });
  await node.sources.upsert('src-rec', {
    externalId: 'rec-a',
    revision: '1',
    observedAt: '2026-12-01T10:00:00Z',
    title: '例会录音',
    kind: 'message',
    layer: 'original',
    text: 'SPEAKER_00 决定周五发布新版本。',
  });
  while (await node.materialOrganizer.tick(50));
  const matA = (await node.materials.get(materialId('src-rec', 'rec-a')))!;
  const anchorA = (await node.materials.evidenceIds(matA.ref))[0]!;
  const rawA = (await node.memories.readEvidence([anchorA]))[0]!;
  const quoteA = 'SPEAKER_00 决定周五发布新版本。';
  const oldMemId = randomUUID();
  await db.run('INSERT INTO memories(id,created_at,json) VALUES($1,$2,$3)', [
    oldMemId,
    '2026-12-01T10:05:00.000Z',
    JSON.stringify({
      id: oldMemId,
      version: 1,
      domain: 'personal',
      tier: 'episode',
      kind: 'episodic',
      status: 'published',
      title: 'SPEAKER_00 的发言',
      statement: quoteA,
      uncertainty: '',
      evidenceIds: [anchorA],
      evidence: [{ id: anchorA, quote: quoteA, offset: Math.max(0, rawA.ocrText.indexOf(quoteA)), length: quoteA.length, contentHash: sha256(rawA.ocrText), capturedAt: rawA.capturedAt, receivedAt: rawA.receivedAt ?? now }],
      admission: { layer: 'memory', attribution: 'observed', reason: 'Speaker unresolved', scope: 'personal' },
      createdAt: '2026-12-01T10:05:00.000Z',
      model: 'fixture-model',
      runId: 'old-run',
      skillVersion: '1',
      fingerprint: sha256(oldMemId),
    }),
  ]);
  await db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('memory',$1,'item',$2,'evidence','{}',$3)", [oldMemId, anchorA, now]);
  await db.run('INSERT INTO memory_checkpoints(key,evidence_id,completed_at) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', ['old-ck:' + oldMemId, anchorA, '2026-12-01T10:05:00.000Z']);

  // Transcript file for forget-residue test.
  const fileText = 'PRIVATE_U43_FORGET_TOKEN_99881';
  const fileSaved = await node.files.transcriptRevision(
    'src-rec',
    { externalId: 'secret-file', kind: 'file', title: 'Secret Audio', observedAt: now, deleted: false },
    fileText,
    { coverage: 'full', durationMs: 1200, engine: 'fixture', segments: [{ startMs: 0, endMs: 1200, text: fileText }] },
    () => {},
  );
  const fileId = fileSaved.id;
  const chunkId = String((await db.get('SELECT id FROM item_chunks WHERE item_id=$1', [fileId]) as { id: string }).id);
  const fileAssetHash = sha256('u43-file-asset');
  await db.run('INSERT INTO assets(hash,bytes,parts,created_at) VALUES($1,128,1,$2)', [fileAssetHash, now]);
  await db.run('UPDATE items SET asset_hash=$1 WHERE id=$2', [fileAssetHash, fileId]);
  await db.run("INSERT INTO context_annotations(target_type,target_id,owner_relation,note,revision,updated_at) VALUES('item', $1, 'owner', 'Secret note', 1, $2)", [fileId, now]);

  // 4. Confirm owner identity -> 0 automatic historical reprocess jobs.
  assert.equal((await node.app.inject({ url: '/api/owner-identity/reprocess-candidates', headers })).json().count, 0);
  const jobsBeforeConfirm = (await node.memoryPipeline.list()).length;
  const confirmRes = await node.app.inject({
    method: 'POST',
    url: '/api/owner-identity/confirm',
    headers,
    payload: { canonicalName: '林舟' },
  });
  assert.equal(confirmRes.statusCode, 200, confirmRes.body);
  assert.equal((await node.memoryPipeline.list()).length, jobsBeforeConfirm, 'confirming identity triggers 0 automatic jobs');

  // 5. Explicit doubtful-history reprocess: read-only GET preview, then explicit POST.
  // A read-only transaction forbids SQL writes, while the per-transaction
  // table counters also expose a write rolled back to a nested savepoint.
  const previewRes=await db.transaction(async tx=>{
    await tx.exec('SET TRANSACTION READ ONLY');
    const writes=()=>tx.all('SELECT relname,n_tup_ins,n_tup_upd,n_tup_del FROM pg_stat_xact_user_tables ORDER BY relname');
    const before=await writes();
    const preview=await node.app.inject({url:'/api/owner-identity/reprocess-candidates',headers});
    assert.equal(preview.statusCode,200,preview.body);
    assert.deepEqual(await writes(),before);
    return preview;
  });
  assert.equal(previewRes.json().count, 1);
  const triggerRes = await node.app.inject({ method: 'POST', url: '/api/owner-identity/reprocess-candidates', headers, payload: {} });
  assert.equal(triggerRes.statusCode, 200, triggerRes.body);
  assert.equal(triggerRes.json().queued, 1);
  assert.equal(triggerRes.json().jobIds.length, 1);

  // 6. Edit single-item annotation anytime (no 409) & recompute.
  const ann1 = await node.app.inject({
    method: 'PUT',
    url: `/api/annotations/item/${encodeURIComponent(matA.id)}`,
    headers,
    payload: { ownerRelation: 'third_party', note: '第一次补充说明' },
  });
  assert.equal(ann1.statusCode, 200, ann1.body);
  assert.equal(ann1.json().annotation.revision, 1);
  assert.equal(ann1.json().resolved.ownerRelation, 'third_party');
  assert.equal(ann1.json().reprocessedJobIds.length, 1);
  const ann2 = await node.app.inject({
    method: 'PUT',
    url: `/api/annotations/item/${encodeURIComponent(matA.id)}`,
    headers,
    payload: { note: '第二次随时修改说明' },
  });
  assert.equal(ann2.statusCode, 200, ann2.body);
  assert.equal(ann2.json().annotation.revision, 2);
  assert.notEqual((await node.materials.get(matA.id))!.revision, matA.revision);

  // 7. Tier 1: release original binary asset while retaining item text & record.
  const relRes = await node.store.releaseOriginal(capId);
  assert.ok(relRes.releasedItemIds.includes(capId));
  assert.equal((await db.get('SELECT asset_hash FROM items WHERE id=$1', [capId]))!.asset_hash, null);
  assert.equal(await db.get('SELECT 1 FROM assets WHERE hash=$1', [capRow!.asset_hash]), undefined);
  assert.equal((await node.store.search({ query: 'omega-u43-7712' })).length, 1, 'releaseOriginal preserves searchable text');

  // 8. Tier 2: normal delete hides item & clears FTS while preserving published memory.
  const publishMemory=async (id:string,title:string,statement:string)=>{
    const memory=await node.memories.extract(await fixtureMemoryResult(node.memories,{
      answer:JSON.stringify({memories:[{title,statement,uncertainty:'Generated',evidenceIds:[id]}]}),
      citations:[{id,capturedAt:now,appName:'Generated',excerpt:''}],trace:[],runId:randomUUID(),
    }),'fixture');
    return (await node.memories.publish(memory.items[0]!.id)).id;
  };
  const keepMemId=await publishMemory(capId,'Kept Memory','Kept across normal delete');
  const normRes = await node.app.inject({ method: 'DELETE', url: `/api/captures/${capId}?mode=normal`, headers });
  assert.equal(normRes.statusCode, 200, normRes.body);
  assert.ok((await db.get('SELECT deleted_at FROM items WHERE id=$1', [capId]))!.deleted_at, 'normal delete soft-deletes item');
  assert.equal((await node.store.search({ query: 'omega-u43-7712' })).length, 0, 'normal delete removes item from search');
  assert.equal((await db.get("SELECT count(*) n FROM items WHERE id=$1 AND deleted_at IS NULL", [capId]))!.n, 0);
  assert.ok(await db.get('SELECT 1 FROM memories WHERE id=$1', [keepMemId]), 'normal delete preserves published memory');

  // 9. Tier 3: full privacy forget -> zero residue across items, item_outputs, item_chunks, items_fts, evidence_links, context_annotations, assets, memories.
  const forgetMemId=await publishMemory(chunkId,'Forgotten Memory',fileText);
  const forgetRes = await node.app.inject({ method: 'DELETE', url: `/api/captures/${fileId}?mode=forget`, headers });
  assert.equal(forgetRes.statusCode, 200, forgetRes.body);
  assert.equal((await db.get('SELECT count(*) n FROM items WHERE id=$1', [fileId]))!.n, 0);
  assert.equal((await db.get('SELECT count(*) n FROM item_outputs WHERE item_id=$1', [fileId]))!.n, 0);
  assert.equal((await db.get('SELECT count(*) n FROM item_chunks WHERE item_id=$1', [fileId]))!.n, 0);
  assert.equal((await db.get('SELECT count(*) n FROM item_chunks WHERE item_id=$1 OR id=$2', [fileId, chunkId]))!.n, 0);
  assert.equal((await node.files.search({ query: fileText })).length, 0);
  assert.equal((await db.get('SELECT count(*) n FROM evidence_links WHERE target_id IN ($1,$2,$3) OR owner_id IN ($4,$5,$6)', [fileId, chunkId, `capture:${fileId}`, fileId, chunkId, forgetMemId]))!.n, 0);
  assert.equal((await db.get("SELECT count(*) n FROM context_annotations WHERE target_id=$1", [fileId]))!.n, 0);
  assert.equal((await db.get('SELECT count(*) n FROM assets WHERE hash=$1', [fileAssetHash]))!.n, 0);
  assert.equal((await db.get('SELECT count(*) n FROM memories WHERE id=$1', [forgetMemId]))!.n, 0);
  assert.deepEqual(await db.all('SELECT conname FROM pg_constraint WHERE connamespace=current_schema()::regnamespace AND contype=\'f\' AND NOT convalidated'), []);

  // 10. Refuse the old epoch before touching its table or trigger.
  await checkOldEpochRefusal(db,`CREATE TABLE captures(id TEXT PRIMARY KEY);
    CREATE FUNCTION old_fts() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
    CREATE TRIGGER captures_fts_insert AFTER INSERT ON captures FOR EACH ROW EXECUTE FUNCTION old_fts();`);
  await node.app.close();
  const reopened = await Store.open(dir,{databaseUrl:''});
  try {
    await assertNativeSearchIndexes(reopened.db);
    assert.equal(await reopened.db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname='captures'"), undefined);
    assert.equal(await reopened.db.get("SELECT 1 FROM pg_trigger WHERE tgname='captures_fts_insert'"), undefined);
  } finally {
    await reopened.close();
  }
});
