import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { buildApp } from '../src/app.js';
import type { ConfigurationPlatformOptions } from '../src/config.js';
import { gmailSyncState } from '../src/connectors/gmail-state.js';
import { larkDocumentState } from '../src/connectors/lark-state.js';
import { mcpImportState } from '../src/connectors/mcp-import-state.js';
import { EvidenceStore as Store } from '../src/evidence-store.js';
import { EVIDENCE_LINK_OWNER, EVIDENCE_LINK_ROLE, EVIDENCE_LINK_TARGET, addEvidenceLinks } from '../src/evidence-links.js';
import { materialId } from '../src/materials.js';
import { insertMemoryRow } from '../src/memory-storage-schema.js';
import { assertMemoryPhaseAuthority, deleteContextArtifacts } from '../src/retirement-hooks.js';
import { RETIRED_DEPENDENCY_TABLES } from '../src/unified-storage.js';
import { WorkingMemory } from '../src/working-memory.js';

const inactive = {
  configured: false,
  query: async () => { throw Error('No fixture model call authorized'); },
  close: async () => {},
};

const config = (dataDir: string): ConfigurationPlatformOptions => ({
  path: join(dataDir, 'mote.yaml'),
  privateCredential: { token: 'generated-u3-2-owner-token', tokenPath: 'generated' },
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

function walkTsFiles(root: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root)) {
    const full = join(root, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkTsFiles(full));
    else if (/\.(ts|mts|js|mjs)$/.test(entry)) out.push(full);
  }
  return out;
}

test('U3-2: fresh vault drops item_artifacts/ctx_artifact_edges, enforces CHECK boundaries, and has 0 non-FTS triggers', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-u3-2-schema-'));
  const node = await buildApp(config(dir), { agent: inactive, backgroundWorker: false });
  t.after(async () => {
    await node.app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const db = node.store.db;

  // 1. Retired tables do not exist on a fresh vault.
  for (const retired of [...RETIRED_DEPENDENCY_TABLES, 'item_artifacts', 'ctx_artifact_edges']) {
    assert.equal(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(retired),
      undefined,
      `retired table ${retired} must not exist`,
    );
  }

  // 2. Exact trigger inventory on fresh buildApp: ONLY the 9 pure FTS5 sync triggers.
  const triggers = (
    db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' ORDER BY name").all() as { name: string }[]
  ).map(r => r.name);
  assert.deepEqual(triggers, [
    'captures_fts_delete',
    'captures_fts_insert',
    'captures_fts_update',
    'file_chunk_fts_unified_delete',
    'file_chunk_fts_unified_insert',
    'file_chunk_fts_unified_update',
    'memories_fts_unified_delete',
    'memories_fts_unified_insert',
    'memories_fts_unified_update',
  ]);

  // 3. Static scan of apps/server/src confirms zero non-FTS CREATE TRIGGER definitions.
  const srcRoot = fileURLToPath(new URL('../src', import.meta.url));
  const foundTriggers: string[] = [];
  for (const file of walkTsFiles(srcRoot)) {
    const text = readFileSync(file, 'utf8');
    const regex = /CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_]+)/gi;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      foundTriggers.push(`${file.slice(srcRoot.length + 1)}:${m[1]}`);
    }
  }
  assert.equal(foundTriggers.length, 12, `expected exactly 12 FTS triggers in src, got: ${foundTriggers.join(', ')}`);
  assert.deepEqual(
    foundTriggers.filter(entry => !/_fts_/.test(entry.split(':')[1] ?? '')),
    [],
    `unexpected non-FTS triggers in src: ${foundTriggers.join(', ')}`,
  );

  // 4. CHECK constraints reject runtime queue/cursor kinds in item_outputs and derived outputs in pipeline_work_queue.
  const now = '2026-12-18T00:00:00.000Z';
  const insertOutput = db.prepare(
    "INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,?,?,?,'{}',1,?,?)",
  );
  for (const forbidden of ['ctx_dirty', 'perception_job', 'asset_pin', 'gmail_sync_member', 'source_pipeline_work', 'memory_phase_output']) {
    assert.throws(
      () => insertOutput.run(`bad-out:${forbidden}`, 'item-1', forbidden, '1', '', now, now),
      /CHECK constraint failed/,
      `item_outputs must reject kind=${forbidden}`,
    );
  }
  const insertQueue = db.prepare(
    "INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,?,?,?,'{}',1,?,?)",
  );
  for (const forbidden of ['ctx_artifact', 'perception_result', 'image_product', 'file_review']) {
    assert.throws(
      () => insertQueue.run(`bad-q:${forbidden}`, 'item-1', forbidden, '1', '', now, now),
      /CHECK constraint failed/,
      `pipeline_work_queue must reject kind=${forbidden}`,
    );
  }

  // 5. Reopening drops resurrected legacy item_artifacts / ctx_artifact_edges tables.
  db.exec('CREATE TABLE item_artifacts(id TEXT PRIMARY KEY); CREATE TABLE ctx_artifact_edges(id TEXT PRIMARY KEY);');
  const reopened = new Store(dir);
  try {
    assert.equal(reopened.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='item_artifacts'").get(), undefined);
    assert.equal(reopened.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ctx_artifact_edges'").get(), undefined);
  } finally {
    reopened.close();
  }
});

test('U3-2: migrated stores and explicit lifecycle hooks preserve trigger semantics', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-u3-2-hooks-'));
  const node = await buildApp(config(dir), { agent: inactive, backgroundWorker: false });
  t.after(async () => {
    await node.app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const db = node.store.db;
  const now = '2026-12-18T01:00:00.000Z';

  // 1. Connector sync state persists in plugin_kv (gmail, lark, mcp-import).
  const gmail = gmailSyncState(node.store);
  gmail.touchMember('src-gmail', 'msg-1', 'e1');
  gmail.touchMember('src-gmail', 'msg-2', 'e2');
  assert.deepEqual(gmail.staleMembers('src-gmail', 'e2'), ['msg-1']);
  assert.ok(db.prepare("SELECT 1 FROM plugin_kv WHERE plugin_id='gmail-sync' AND namespace='src-gmail' AND key='msg-1'").get());
  gmail.forgetMember('src-gmail', 'msg-1');
  assert.deepEqual(gmail.staleMembers('src-gmail', 'e2'), []);

  const lark = larkDocumentState(node.store, 'acct-1', 'src-lark', 'docs');
  lark.set('pending:doc-1', { token: 'doc-1' });
  lark.set('alias:tok-1', 'doc-1');
  assert.deepEqual(lark.get('pending:doc-1'), { token: 'doc-1' });
  assert.ok(db.prepare("SELECT 1 FROM plugin_kv WHERE plugin_id='lark-doc-sync' AND key='pending:doc-1'").get());
  db.prepare(
    "INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,'src-lark','file_forgotten','doc-1','','{}',1,?,?)",
  ).run('ffg:src-lark:doc-1', now, now);
  lark.sweepForgotten();
  assert.equal(lark.get('pending:doc-1'), undefined);

  const mcp = mcpImportState(node.store);
  mcp.save('src-mcp', 'ident-1', '["a","b"]');
  assert.equal(mcp.members('src-mcp', 'ident-1'), '["a","b"]');
  assert.ok(db.prepare("SELECT 1 FROM plugin_kv WHERE plugin_id='mcp-import' AND namespace='src-mcp' AND key='ident-1'").get());

  // 2. WorkingMemory lives in runtime_state and deletes on conversations.delete(id).
  const wm = new WorkingMemory(node.store, node.conversations);
  const convId = node.conversations.append(undefined, { question: 'Generated question' }, {
    answer: 'Generated answer',
    citations: [],
    trace: [],
    runId: randomUUID(),
  }).conversationId;
  db.prepare('INSERT INTO runtime_state(key,value,updated_at) VALUES(?,?,?)').run(
    `wm:${convId}`,
    JSON.stringify({ text: 'summary', coveredThroughSeq: 0, contextVersion: 0, generatedAt: now, fingerprint: 'fp', evidenceDependencies: { version: 1, complete: true, ids: [] } }),
    now,
  );
  wm.reset(convId);
  assert.equal(db.prepare('SELECT 1 FROM runtime_state WHERE key=?').get(`wm:${convId}`), undefined);
  db.prepare('INSERT INTO runtime_state(key,value,updated_at) VALUES(?,?,?)').run(`wm:${convId}`, '{}', now);
  node.conversations.delete(convId);
  assert.equal(db.prepare('SELECT 1 FROM runtime_state WHERE key=?').get(`wm:${convId}`), undefined);

  // 3. store.ingest populates context_at/event_time_basis/observation_key + perception_job + image_input; store.delete cleans them.
  const imgBytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#336699' } }).png().toBuffer();
  const capId = randomUUID();
  await node.store.ingest({
    id: capId,
    deviceId: 'dev-u3-2',
    deviceName: 'Generated Dev',
    platform: 'macos',
    capturedAt: now,
    durationMs: 0,
    appId: 'com.example.Notes',
    appName: 'Notes',
    windowTitle: 'Draft',
    ocrText: '',
    source: 'screen',
    privacy: { excluded: false, redacted: false, mode: 'local' },
    imageMime: 'image/png',
    imageBase64: imgBytes.toString('base64'),
  });
  const capRow = db.prepare('SELECT context_at, event_time_basis, observation_key FROM captures WHERE id=?').get(capId) as {
    context_at: string | null;
    event_time_basis: string | null;
    observation_key: string | null;
  };
  assert.equal(capRow.context_at, now);
  assert.ok(capRow.event_time_basis);
  assert.ok(capRow.observation_key);
  assert.equal(
    db.prepare("SELECT content_text FROM pipeline_work_queue WHERE id=? AND kind='perception_job'").get(`pjob:${capId}:ocr`)?.content_text,
    'waiting',
  );
  assert.ok(db.prepare("SELECT 1 FROM pipeline_work_queue WHERE id=? AND kind='image_input'").get(`img_in:${capId}`));
  node.store.delete(capId);
  assert.equal(db.prepare("SELECT count(*) n FROM pipeline_work_queue WHERE item_id=?").get(capId)!.n, 0);

  // 4. EvidenceArchive.save writes ctx_artifact + evidence_links; deleteContextArtifacts cascades and marks dependent memory stale.
  node.sources.register({ id: 'src-arc', name: 'Arc', kind: 'upload', deviceId: 'dev-arc', platform: 'import', retention: 'archive' });
  const arcCap = await node.sources.upsert('src-arc', {
    externalId: 'e1',
    revision: 'r1',
    observedAt: now,
    kind: 'message',
    layer: 'original',
    text: 'Generated archive observation',
  });
  const fp = node.store.archive.fingerprint(arcCap.id)!;
  const seg = node.store.archive.save('u32-seg', 'grp-u32', 'rev-1', { kind: 'segment', text: 'seg body', metadata: {} }, [{ id: arcCap.id, fingerprint: fp }], 'proc', '1', 'cfg', [arcCap.id], [], []);
  const sem = node.store.archive.save('u32-sem', 'grp-u32', 'rev-1', { kind: 'semantic', text: 'sem body', metadata: {} }, [{ id: arcCap.id, fingerprint: fp }], 'proc', '1', 'cfg', [arcCap.id], [{ id: seg.id, revision: seg.revision }], []);
  assert.equal(sem.id, 'u32-sem');
  const memId = randomUUID();
  insertMemoryRow(db, memId, now, { id: memId, title: 'Dep mem', statement: 'Derived from sem', status: 'published', domain: 'personal', kind: 'fact' });
  addEvidenceLinks(db, EVIDENCE_LINK_OWNER.memory, memId, EVIDENCE_LINK_TARGET.ctxArtifact, ['u32-sem'], EVIDENCE_LINK_ROLE.artifactDep, { createdAt: now });
  const turn = node.conversations.append(undefined, { question: 'Q' }, {
    answer: 'A',
    citations: [],
    trace: [],
    runId: randomUUID(),
    evidenceDependencies: { version: 1, complete: true, ids: ['u32-sem'] },
  });
  deleteContextArtifacts(db, ['u32-seg']);
  assert.equal(node.store.archive.get('u32-seg'), undefined);
  assert.equal(node.store.archive.get('u32-sem'), undefined);
  assert.equal(db.prepare("SELECT count(*) n FROM evidence_links WHERE owner_type='ctx_artifact' AND owner_id IN ('u32-seg','u32-sem')").get()!.n, 0);
  const memStatus = (db.prepare("SELECT json_extract(json,'$.status') s FROM memories WHERE id=?").get(memId) as { s: string }).s;
  assert.equal(memStatus, 'stale');
  assert.equal(node.conversations.get(turn.conversationId).turns[0]!.evidenceStale, true);

  // 5. materials.forget cleans outbound_exports, material_state, material_index_request, and unreferenced block payloads.
  const matCap = await node.sources.upsert('src-arc', {
    externalId: 'm1',
    revision: 'r1',
    observedAt: now,
    kind: 'message',
    layer: 'original',
    text: 'Generated unique payload for material forget check 9f8e7d',
  });
  const mat = node.materials.publish({
    id: materialId('src-arc', 'm1'),
    kind: 'mote.note',
    schemaVersion: 1,
    title: 'Forgettable Material',
    origin: { sourceId: 'src-arc', externalId: 'm1', firstAt: now, lastAt: now },
    blocks: [{ id: 'b0', kind: 'text', format: 'plain', text: 'Generated unique payload for material forget check 9f8e7d', memberIds: ['m0'] }],
    members: [{ id: 'm0', kind: 'capture', ref: 'capture:' + matCap.id }],
    coverage: { state: 'complete' },
    fidelity: { state: 'lossless' },
    retention: { original: 'retained', policy: 'keep' },
  });
  const payloadHashes = (db.prepare('SELECT payload_hash FROM material_blocks WHERE material_id=? AND payload_hash IS NOT NULL').all(mat.id) as { payload_hash: string }[]).map(r => r.payload_hash);
  db.prepare(
    "INSERT INTO outbound_exports(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'outbound_export_item','1','inst','{}',1,?,?)",
  ).run(`oei:${mat.id}`, mat.id, now, now);
  db.prepare(
    "INSERT OR REPLACE INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_index_request','1','pending','{}',1,?,?)",
  ).run(`mat_idx:${mat.id}`, mat.id, now, now);
  assert.equal(node.materials.forget(mat.id), true);
  assert.equal(db.prepare('SELECT count(*) n FROM outbound_exports WHERE item_id=?').get(mat.id)!.n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM material_state WHERE item_id=?').get(mat.id)!.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM pipeline_work_queue WHERE item_id=? AND kind='material_index_request'").get(mat.id)!.n, 0);
  for (const h of payloadHashes) {
    assert.equal(db.prepare('SELECT 1 FROM material_block_payloads WHERE hash=?').get(h), undefined);
  }

  // 6. assertMemoryPhaseAuthority throws when batch is superseded.
  const mjId = randomUUID();
  const mbId = randomUUID();
  db.prepare('INSERT INTO memory_jobs VALUES(?,?,?)').run(mjId, now, JSON.stringify({ id: mjId, status: 'running' }));
  db.prepare('INSERT INTO memory_batches(id,job_id,idx,json) VALUES(?,?,?,?)').run(mbId, mjId, 0, JSON.stringify({ id: mbId, index: 0, status: 'running' }));
  assert.doesNotThrow(() => assertMemoryPhaseAuthority(db, mbId));
  db.prepare("UPDATE memory_batches SET json=json_set(json,'$.status','superseded') WHERE id=?").run(mbId);
  assert.throws(() => assertMemoryPhaseAuthority(db, mbId), /Memory phase authority retired/);

  // 7. action_job rows in pipeline_work_queue stay in sync with jobs for actions.extract steps.
  const jobKey = 'act-key-' + randomUUID();
  db.prepare("INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES('aj:'||?,?,'action_job','pending',?,?,1,?,?)").run(jobKey, arcCap.id, jobKey, JSON.stringify({ offset: 0, length: 10, fingerprint: 'fp-act', attempts: 0 }), now, now);
  const stepId = node.executor.enqueue('workflow:actions:' + jobKey, 'actions.extract', { jobKey }, {
    id: 'actions:' + jobKey,
    initial: { state: 'blocked', attempts: 2, availableAt: 0 },
  });
  const synced1 = db.prepare("SELECT revision AS status, CAST(json_extract(metadata_json,'$.attempts') AS INTEGER) AS attempts FROM pipeline_work_queue WHERE id=?").get('aj:' + jobKey) as { status: string; attempts: number };
  assert.deepEqual({ ...synced1 }, { status: 'blocked', attempts: 2 });
  node.executor.cancel(stepId);
  const synced2 = db.prepare("SELECT revision AS status FROM pipeline_work_queue WHERE id=?").get('aj:' + jobKey) as { status: string };
  assert.equal(synced2.status, 'cancelled');

  // 8. onActionEvidenceDeleted scrubs related.event before clearing evidence[].
  const propId = 'prop-' + randomUUID();
  db.prepare('INSERT INTO action_proposals(id,json) VALUES(?,?)').run(
    propId,
    JSON.stringify({
      id: propId,
      status: 'proposed',
      version: 1,
      evidence: [{ id: arcCap.id, quote: 'secret' }],
      event: { title: 'Secret meeting', start: null, end: null, timeZone: null, allDay: false, location: '', description: '' },
      related: { event: { title: 'Secret related meeting', start: null, end: null, timeZone: null, allDay: false, location: '', description: '' } },
      uncertainty: 'low',
    }),
  );
  node.store.delete(arcCap.id);
  const scrubbed = JSON.parse(String((db.prepare('SELECT json FROM action_proposals WHERE id=?').get(propId) as { json: string }).json)) as {
    status: string;
    evidence: unknown[];
    event: { title: string };
    related: { event: { title: string } };
  };
  assert.equal(scrubbed.status, 'stale');
  assert.deepEqual(scrubbed.evidence, []);
  assert.equal(scrubbed.event.title, '来源已删除的日程建议');
  assert.equal(scrubbed.related.event.title, '来源已删除的日程建议');
});
