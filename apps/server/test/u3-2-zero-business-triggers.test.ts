import {assertNativeSearchIndexes,checkOldEpochRefusal} from './helpers/pg-catalog.js';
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
import {MemoryPhaseOutputs} from '../src/memory-phase-outputs.js';
import {removeArtifacts} from '../src/pg-evidence.js';
import { RETIRED_DEPENDENCY_TABLES } from './fixtures/retired-tables.js';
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

test('U3-2: fresh vault drops item_artifacts/ctx_artifact_edges, enforces CHECK boundaries, and has zero user triggers', async t => {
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
      await db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname=$1", [retired]),
      undefined,
      `retired table ${retired} must not exist`,
    );
  }

  await assertNativeSearchIndexes(db);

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
  assert.deepEqual(foundTriggers,[], 'PostgreSQL search is index-backed and lifecycles have no business triggers');

  // 4. CHECK constraints reject runtime queue/cursor kinds in item_outputs and derived outputs in pipeline_work_queue.
  const now = '2026-12-18T00:00:00.000Z';
  const insertOutput = "INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,$3,$4,$5,'{}',true,$6,$7)";
  for (const forbidden of ['ctx_dirty', 'perception_job', 'asset_pin', 'gmail_sync_member', 'source_pipeline_work', 'memory_phase_output']) {
    await assert.rejects(
      db.run(insertOutput,[`bad-out:${forbidden}`, 'item-1', forbidden, '1', '', now, now]),
      {code:'23514'},
      `item_outputs must reject kind=${forbidden}`,
    );
  }
  const insertQueue = "INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,$3,$4,$5,'{}',true,$6,$7)";
  for (const forbidden of ['ctx_artifact', 'perception_result', 'image_product', 'file_review']) {
    await assert.rejects(
      db.run(insertQueue,[`bad-q:${forbidden}`, 'item-1', forbidden, '1', '', now, now]),
      {code:'23514'},
      `pipeline_work_queue must reject kind=${forbidden}`,
    );
  }

  // 5. Refuse an older artifact schema without rewriting it and reopen cleanly.
  await checkOldEpochRefusal(db,'CREATE TABLE item_artifacts(id TEXT PRIMARY KEY); CREATE TABLE ctx_artifact_edges(id TEXT PRIMARY KEY);');
  await node.app.close();
  const reopened = await Store.open(dir,{databaseUrl:''});
  try {
    assert.equal(await reopened.db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname='item_artifacts'"), undefined);
    assert.equal(await reopened.db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname='ctx_artifact_edges'"), undefined);
  } finally {
    await reopened.close();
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
  await gmail.touchMember('src-gmail', 'msg-1', 'e1');
  await gmail.touchMember('src-gmail', 'msg-2', 'e2');
  assert.deepEqual(await gmail.staleMembers('src-gmail', 'e2'), ['msg-1']);
  assert.ok(await db.get("SELECT 1 FROM plugin_kv WHERE plugin_id='gmail-sync' AND namespace='src-gmail' AND key='msg-1'"));
  await gmail.forgetMember('src-gmail', 'msg-1');
  assert.deepEqual(await gmail.staleMembers('src-gmail', 'e2'), []);

  const lark = larkDocumentState(node.store, 'acct-1', 'src-lark', 'docs');
  await lark.set('pending:doc-1', { token: 'doc-1' });
  await lark.set('alias:tok-1', 'doc-1');
  assert.deepEqual(await lark.get('pending:doc-1'), { token: 'doc-1' });
  assert.ok(await db.get("SELECT 1 FROM plugin_kv WHERE plugin_id='lark-doc-sync' AND key='pending:doc-1'"));
  await db.run("INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,'src-lark','file_forgotten','doc-1','','{}',true,$2,$3)", ['ffg:src-lark:doc-1', now, now]);
  await lark.sweepForgotten();
  assert.equal(await lark.get('pending:doc-1'), undefined);

  const mcp = mcpImportState(node.store);
  await mcp.save('src-mcp', 'ident-1', '["a","b"]');
  assert.equal(await mcp.members('src-mcp', 'ident-1'), '["a","b"]');
  assert.ok(await db.get("SELECT 1 FROM plugin_kv WHERE plugin_id='mcp-import' AND namespace='src-mcp' AND key='ident-1'"));

  // 2. WorkingMemory lives in runtime_state and deletes on conversations.delete(id).
  const wm = new WorkingMemory(node.store, node.conversations);
  const convId = (await node.conversations.append(undefined, { question: 'Generated question' }, {
    answer: 'Generated answer',
    citations: [],
    trace: [],
    runId: randomUUID(),
  })).conversationId;
  await db.run('INSERT INTO runtime_state(key,value,updated_at) VALUES($1,$2,$3)', [
    `wm:${convId}`,
    JSON.stringify({ text: 'summary', coveredThroughSeq: 0, contextVersion: 0, generatedAt: now, fingerprint: 'fp', evidenceDependencies: { version: 1, complete: true, ids: [] } }),
    now,
  ]);
  await wm.reset(convId);
  assert.equal(await db.get('SELECT 1 FROM runtime_state WHERE key=$1', [`wm:${convId}`]), undefined);
  await db.run('INSERT INTO runtime_state(key,value,updated_at) VALUES($1,$2,$3)', [`wm:${convId}`, '{}', now]);
  await node.conversations.delete(convId);
  assert.equal(await db.get('SELECT 1 FROM runtime_state WHERE key=$1', [`wm:${convId}`]), undefined);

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
  const capRow = await db.get('SELECT context_at, event_time_basis, observation_key FROM items WHERE id=$1', [capId]) as {
    context_at: Date | null;
    event_time_basis: string | null;
    observation_key: string | null;
  };
  assert.equal(capRow.context_at?.toISOString(), now);
  assert.ok(capRow.event_time_basis);
  assert.ok(capRow.observation_key);
  assert.equal(
    (await db.get("SELECT content_text FROM pipeline_work_queue WHERE id=$1 AND kind='perception_job'", [`pjob:${capId}:ocr`]))?.content_text,
    'waiting',
  );
  assert.ok(await db.get("SELECT 1 FROM pipeline_work_queue WHERE id=$1 AND kind='image_input'", [`img_in:${capId}`]));
  await node.store.delete(capId);
  assert.equal((await db.get("SELECT count(*) n FROM pipeline_work_queue WHERE item_id=$1", [capId]))!.n, 0);

  // 4. EvidenceArchive.save writes ctx_artifact + evidence_links; deleteContextArtifacts cascades and marks dependent memory stale.
  await node.sources.register({ id: 'src-arc', name: 'Arc', kind: 'upload', deviceId: 'dev-arc', platform: 'import', retention: 'archive' });
  const arcCap = await node.sources.upsert('src-arc', {
    externalId: 'e1',
    revision: 'r1',
    observedAt: now,
    kind: 'message',
    layer: 'original',
    text: 'Generated archive observation',
  });
  const fp = (await node.store.archive.fingerprint(arcCap.id))!;
  const seg = await node.store.archive.save('u32-seg', 'grp-u32', 'rev-1', { kind: 'segment', text: 'seg body', metadata: {} }, [{ id: arcCap.id, fingerprint: fp }], 'proc', '1', 'cfg', [arcCap.id], [], []);
  const sem = await node.store.archive.save('u32-sem', 'grp-u32', 'rev-1', { kind: 'semantic', text: 'sem body', metadata: {} }, [{ id: arcCap.id, fingerprint: fp }], 'proc', '1', 'cfg', [arcCap.id], [{ id: seg.id, revision: seg.revision }], []);
  assert.equal(sem.id, 'u32-sem');
  const memId = randomUUID();
  await insertMemoryRow(db, memId, now, { id: memId, title: 'Dep mem', statement: 'Derived from sem', status: 'published', domain: 'personal', kind: 'fact' });
  await addEvidenceLinks(db, EVIDENCE_LINK_OWNER.memory, memId, EVIDENCE_LINK_TARGET.ctxArtifact, ['u32-sem'], EVIDENCE_LINK_ROLE.artifactDep, { createdAt: now });
  const turn = await node.conversations.append(undefined, { question: 'Q' }, {
    answer: 'A',
    citations: [],
    trace: [],
    runId: randomUUID(),
    evidenceDependencies: { version: 1, complete: true, ids: ['u32-sem'] },
  });
  await db.transaction(async tx=>{
    const removed=await removeArtifacts(tx,['u32-seg']);
    assert.deepEqual(removed.sort(),['u32-seg','u32-sem']);
    await node.store.invalidateSemanticEvidence(removed);
  });
  assert.equal(await node.store.archive.get('u32-seg'), undefined);
  assert.equal(await node.store.archive.get('u32-sem'), undefined);
  assert.equal((await db.get("SELECT count(*) n FROM evidence_links WHERE owner_type='ctx_artifact' AND owner_id IN ('u32-seg','u32-sem')"))!.n, 0);
  const memStatus = (await db.get("SELECT (json#>>'{status}') s FROM memories WHERE id=$1", [memId]) as { s: string }).s;
  assert.equal(memStatus, 'stale');
  assert.equal((await node.conversations.get(turn.conversationId)).turns[0]!.evidenceStale, true);

  // 5. materials.forget cleans outbound_exports, material_state, material_index_request, and unreferenced block payloads.
  const matCap = await node.sources.upsert('src-arc', {
    externalId: 'm1',
    revision: 'r1',
    observedAt: now,
    kind: 'message',
    layer: 'original',
    text: 'Generated unique payload for material forget check 9f8e7d',
  });
  const mat = await node.materials.publish({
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
  const payloadHashes = (await db.all("SELECT content_text AS payload_hash FROM material_state WHERE kind='material_block' AND item_id=$1 AND content_text!=''", [mat.id]) as { payload_hash: string }[]).map(r => r.payload_hash);
  await db.run("INSERT INTO outbound_exports(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'outbound_export_item','1','inst','{}',true,$3,$4)", [`oei:${mat.id}`, mat.id, now, now]);
  await db.run("INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'material_index_request','1','pending','{}',true,$3,$4) ON CONFLICT(id) DO UPDATE SET content_text=excluded.content_text", [`mat_idx:${mat.id}`, mat.id, now, now]);
  assert.equal(await node.materials.forget(mat.id), true);
  assert.equal((await db.get('SELECT count(*) n FROM outbound_exports WHERE item_id=$1', [mat.id]))!.n, 0);
  assert.equal((await db.get('SELECT count(*) n FROM material_state WHERE item_id=$1', [mat.id]))!.n, 0);
  assert.equal((await db.get("SELECT count(*) n FROM pipeline_work_queue WHERE item_id=$1 AND kind='material_index_request'", [mat.id]))!.n, 0);
  for (const h of payloadHashes) {
    assert.equal(await db.get("SELECT 1 FROM material_state WHERE id=$1 AND kind='material_payload'", [`mp:${h}`]), undefined);
  }

  // 6. The private phase guard is now exercised by a real grant commit.
  const mjId = randomUUID();
  const mbId = randomUUID();
  await db.run('INSERT INTO memory_jobs VALUES($1,$2,$3)', [mjId, now, JSON.stringify({ id: mjId, status: 'running' })]);
  await db.run('INSERT INTO memory_batches(id,job_id,idx,json) VALUES($1,$2,$3,$4)', [mbId, mjId, 0, JSON.stringify({ id: mbId, index: 0, status: 'running' })]);
  const phases=new MemoryPhaseOutputs(node.store,node.executor);
  const phase=(inputHash:string)=>phases.run({batchId:mbId,jobId:mjId,phase:'extract',inputHash,
    generation:'fixture',signal:new AbortController().signal,validate:()=>true,
    execute:async()=>({text:'generated draft'}),assertCommit:()=>{}});
  assert.deepEqual(await phase('before'),{text:'generated draft'});
  await db.run("UPDATE memory_batches SET json=jsonb_set(json,'{status}',to_jsonb('superseded'::text)) WHERE id=$1", [mbId]);
  await assert.rejects(phase('after'),{code:'input_changed',category:'stale'});
  const retired=await node.executor.get(phases.id(mbId,'extract','after'));
  assert.equal(retired?.state,'superseded');
  assert.equal(retired?.error,'memory_phase_retired');
  assert.equal(await phases.hasExtraction(mbId,'after'),false);

  // 7. action_job rows in pipeline_work_queue stay in sync with jobs for actions.extract steps.
  const jobKey = 'act-key-' + randomUUID();
  await db.run("INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES('aj:'||$1,$2,'action_job','pending',$3,$4,true,$5,$6)", [jobKey, arcCap.id, jobKey, JSON.stringify({ offset: 0, length: 10, fingerprint: 'fp-act', attempts: 0 }), now, now]);
  const stepId = await node.executor.enqueue('workflow:actions:' + jobKey, 'actions.extract', { jobKey }, {
    id: 'actions:' + jobKey,
    initial: { state: 'blocked', attempts: 2, availableAt: 0 },
  });
  const synced1 = await db.get("SELECT revision AS status, CAST((metadata_json#>>'{attempts}') AS INTEGER) AS attempts FROM pipeline_work_queue WHERE id=$1", ['aj:' + jobKey]) as { status: string; attempts: number };
  assert.deepEqual({ ...synced1 }, { status: 'blocked', attempts: 2 });
  await node.executor.cancel(stepId);
  const synced2 = await db.get("SELECT revision AS status FROM pipeline_work_queue WHERE id=$1", ['aj:' + jobKey]) as { status: string };
  assert.equal(synced2.status, 'cancelled');

  // 8. onActionEvidenceDeleted scrubs related.event before clearing evidence[].
  const propId = 'prop-' + randomUUID();
  await db.run('INSERT INTO action_proposals(id,json) VALUES($1,$2)', [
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
  ]);
  await node.store.delete(arcCap.id);
  const scrubbed = JSON.parse(String((await db.get('SELECT json::text AS json FROM action_proposals WHERE id=$1', [propId]) as { json: string }).json)) as {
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
